import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../../server/redact.mjs';

test('masks bearer tokens, API keys and GitHub tokens', () => {
  assert.doesNotMatch(redact('curl -H "Authorization: Bearer abc.def.ghi"'), /abc\.def\.ghi/);
  assert.equal(redact('export KEY=sk-live_1234567890abcdef'), 'export KEY=•••');
  assert.match(redact('git clone https://ghp_ABCDEFGHIJ1234567890@github.com/x/y'), /•••/);
  assert.doesNotMatch(redact('token: hunter2'), /hunter2/);
});

test('masks credentials in URLs and IP addresses', () => {
  assert.equal(redact('postgres://admin:s3cret@db.local/app'), 'postgres://•••@db.local/app');
  assert.equal(redact('ssh root@143.198.87.247'), 'ssh root@•••');
});

test('keeps ordinary text', () => {
  assert.equal(redact('npm run build && git status'), 'npm run build && git status');
  assert.equal(redact(null), '');
});

test('masks prefixed env secrets, auth schemes, multi-cookie headers, and AWS keys', () => {
  assert.equal(redact('DB_PASSWORD=mySecret123 API_SECRET=shortPass99'), 'DB_PASSWORD=••• API_SECRET=•••');
  assert.equal(redact('AWS_ACCESS_KEY_ID=AKIA1234567890ABCDEF'), 'AWS_ACCESS_KEY_ID=•••');
  assert.equal(redact('export JWT_SECRET_KEY=topSecretVal'), 'export JWT_SECRET_KEY=•••');
  assert.equal(redact('key AKIA1234567890ABCDEF ok'), 'key ••• ok');
  assert.equal(redact('curl -H "Authorization: Basic dXNlcjpwYXNz" https://x.test'), 'curl -H "Authorization: Basic •••" https://x.test');
  assert.equal(redact('Authorization: Token tok_abc12345'), 'Authorization: Token •••');
  assert.equal(redact('Authorization: Digest dG9rZW4='), 'Authorization: Digest •••');
  assert.equal(redact('Authorization: rawSecretValue'), 'Authorization: •••');
  assert.equal(redact('curl -H "Cookie: a=1; session_id=secret12345" https://x.test'), 'curl -H "Cookie: •••" https://x.test');
  assert.doesNotMatch(redact('Cookie: a=1; session_id=secret12345\nHost: x.test'), /secret12345/);
  assert.match(redact('Cookie: a=1; session_id=secret12345\nHost: x.test'), /Host: x\.test/);
});
