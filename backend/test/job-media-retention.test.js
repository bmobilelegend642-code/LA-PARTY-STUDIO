'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { MEDIA_TTL_MS, scheduleMediaExpiry, expireJobMedia } = require('../job-media-retention');

test('active jobs are not scheduled for media deletion', () => {
  const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'laparty-media-test-'));
  try {
    const source = path.join(filesDir, 'source.mp4');
    fs.writeFileSync(source, 'media');
    const job = { id: 'active', status: 'running', srcFile: source };

    assert.equal(scheduleMediaExpiry(job, 1000, filesDir), false);
    assert.equal(job.mediaExpiresAt, undefined);
    assert.equal(fs.existsSync(source), true);
  } finally {
    fs.rmSync(filesDir, { recursive: true, force: true });
  }
});

test('terminal job media expires after 90 minutes while its history remains', () => {
  const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'laparty-media-test-'));
  try {
    const source = path.join(filesDir, 'source.mp4');
    const part = path.join(filesDir, 'part.ogg');
    const cookies = path.join(filesDir, 'job-1.cookies.txt');
    fs.writeFileSync(source, 'media');
    fs.writeFileSync(part, 'audio');
    fs.writeFileSync(cookies, 'temporary cookies');
    const job = {
      id: 'job-1',
      status: 'converted',
      url: 'https://example.com/authorized-source',
      srcFile: source,
      parts: [{ file: part }]
    };

    assert.equal(scheduleMediaExpiry(job, 1000, filesDir), true);
    assert.equal(job.mediaExpiresAt, 1000 + MEDIA_TTL_MS);
    assert.equal(expireJobMedia(job, job.mediaExpiresAt - 1, filesDir), false);
    assert.equal(fs.existsSync(source), true);
    assert.equal(expireJobMedia(job, job.mediaExpiresAt, filesDir), true);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.existsSync(part), false);
    assert.equal(fs.existsSync(cookies), false);
    assert.equal(job.url, 'https://example.com/authorized-source');
    assert.equal(job.status, 'converted');
    assert.ok(job.mediaExpiredAt);
  } finally {
    fs.rmSync(filesDir, { recursive: true, force: true });
  }
});
