#!/usr/bin/env node
/**
 * Minimal working demonstration of apnscp/Hostineer's real SOAP auth
 * mechanism (?authkey= query parameter), via a raw curl request with no
 * secret ever touching a shell command-line string.
 *
 * This is a *mechanism* demonstration, not a ready-to-run rotation script.
 * Adapt HOSTINEER_ENDPOINT, the SOAP method/body, and how you obtain
 * apiKey to your own use case.
 *
 * The key arrives encrypted with age (https://github.com/FiloSottile/age) and
 * is decrypted inside this process. Never write the key itself into a command,
 * as an argument or as KEY=<key> in front of it: shell histories and agent
 * session logs keep the whole command.
 *
 * Usage:
 *   HOSTINEER_ENDPOINT=https://<host>:2083/soap \
 *   node authkey-soap-call.js <encrypted-key.age> <age-identity-file> [method]
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execSync, spawnSync } from 'child_process';

const endpoint = process.env.HOSTINEER_ENDPOINT;
const [encryptedKeyPath, identityPath] = process.argv.slice(2);

if (!endpoint || !encryptedKeyPath || !identityPath) {
  console.error('Set HOSTINEER_ENDPOINT, and give the encrypted key and the age identity file.');
  process.exit(1);
}

// age writes the plaintext to a pipe that only this process reads.
const decrypted = spawnSync('age', ['--decrypt', '-i', identityPath, encryptedKeyPath], {
  encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
});
const apiKey = decrypted.status === 0 ? decrypted.stdout.trim() : '';
if (!apiKey) {
  console.error('The key could not be decrypted.');
  process.exit(1);
}

// Any read-only, zero-argument method is a safe way to prove auth works
// before building a real call. common_get_uptime is a reasonable default,
// but confirm the method actually exists on the target account first.
const soapMethod = process.argv[4] || 'common_get_uptime';

const soapRequest = `<?xml version="1.0" encoding="UTF-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body>
    <${soapMethod}/>
  </soap:Body>
</soap:Envelope>`;

// The authkey goes into the curl config file's `url =` directive, not a
// header and not the command line — there is no header for this API, the
// query string itself is the auth, so the whole URL (secret included)
// stays inside a file only curl reads, referenced by path only. This is
// the same "never let the secret become part of the string execSync
// treats as the command" property you'd want for any other credential.
let curlConfigPath;
try {
  const endpointWithAuth = `${endpoint}?authkey=${encodeURIComponent(apiKey)}`;
  curlConfigPath = path.join(os.tmpdir(), `curl-cfg-${Date.now()}`);
  const fd = fs.openSync(curlConfigPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeSync(fd,
      `url = "${endpointWithAuth}"\n` +
      `header = "Content-Type: text/xml; charset=utf-8"\n` +
      `header = "SOAPAction: http://apnscp.com/namespaces/apnscp#${soapMethod}"\n` +
      'write-out = "\\n%{http_code}"\n'
    );
  } finally {
    fs.closeSync(fd);
  }

  // -q skips ~/.curlrc, and curl's messages are dropped: one "verbose" line in
  // that file would print the whole URL, key included.
  const output = execSync(
    `curl -q -s -X POST -K "${curlConfigPath}" --data-binary @-`,
    { input: soapRequest, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] }
  );

  const response = output.slice(0, output.lastIndexOf('\n'));
  const httpStatus = output.slice(output.lastIndexOf('\n') + 1);

  // Never blindly echo the response: not every apnscp installation's fault
  // handling has been verified not to echo request context back. Confirm
  // it doesn't contain the key before printing anything from it.
  const bare = (text) => text.replace(/%2d|[\s-]/gi, '').toLowerCase();
  // Part of the key counts too: a message can cut the URL short.
  const key = bare(apiKey);
  const answer = bare(response);
  let responseIsCleanOfKey = !answer.includes(key);
  for (let i = 0; i + 12 <= key.length; i++) {
    if (answer.includes(key.slice(i, i + 12))) responseIsCleanOfKey = false;
  }
  const isNonAuthFault = /Fault/i.test(response) && !new RegExp(`${soapMethod}Response`, 'i').test(response);

  if (!responseIsCleanOfKey) {
    console.log('Response withheld: it appears to contain the API key. Response length:', response.length, 'bytes.');
  } else if (['401', '403'].includes(httpStatus)) {
    console.log(`Refused: HTTP ${httpStatus}. The key was not accepted.`);
    process.exitCode = 1;
  } else if (isNonAuthFault) {
    // A SOAP fault here (e.g. "Missing parameter", "Unknown method") means
    // authentication SUCCEEDED and you've reached real method processing --
    // it is a normal application-level error, not an auth problem. An auth
    // failure looks different: typically a 401 at the HTTP layer before any
    // SOAP envelope comes back at all.
    console.log('Got a SOAP fault (see below) -- if it is about the method/params rather than credentials, auth worked fine:');
    console.log(response);
  } else if (!new RegExp(`${soapMethod}Response`, 'i').test(response)) {
    console.log(`This is no answer to ${soapMethod} (HTTP ${httpStatus}), so it doesn't show whether the key works. Response length:`, response.length, 'bytes.');
    process.exitCode = 1;
  } else {
    console.log('Authenticated. Response:');
    console.log(response);
  }
} catch (e) {
  // The error object holds curl's output, and that can hold the key.
  console.error(`The call failed (curl exit code ${e.status ?? 'unknown'}).`);
  process.exitCode = 1;
} finally {
  if (curlConfigPath) {
    try {
      fs.unlinkSync(curlConfigPath);
    } catch (e) {
      console.error(`Warning: failed to delete curl config at ${curlConfigPath}: ${e.message}`);
    }
  }
}
