'use strict';

const fs = require('fs');
const path = require('path');

const MEDIA_TTL_MS = 90 * 60 * 1000;

function jobMediaPaths(job, filesDir) {
  const parts = Array.isArray(job.parts) ? job.parts.map(part => part && part.file) : [];
  return [...new Set([
    job.srcFile,
    ...parts,
    path.join(filesDir, `${job.id}.cookies.txt`)
  ].filter(file => typeof file === 'string' && file))];
}

function scheduleMediaExpiry(job, now, filesDir) {
  if (!job || job.status === 'running' || job.status === 'queued' || job.mediaExpiredAt || job.mediaExpiresAt) return false;
  if (!jobMediaPaths(job, filesDir).some(file => fs.existsSync(file))) return false;
  job.finishedAt = Number(job.finishedAt) || now;
  job.mediaExpiresAt = job.finishedAt + MEDIA_TTL_MS;
  return true;
}

function expireJobMedia(job, now, filesDir) {
  if (!job || job.status === 'running' || job.status === 'queued' || job.mediaExpiredAt || !job.mediaExpiresAt || now < job.mediaExpiresAt) return false;
  let success = true;
  for (const file of jobMediaPaths(job, filesDir)) {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.error('[media cleanup]', job.id, error.message);
        success = false;
      }
    }
  }
  if (!success) return false;
  job.mediaExpiredAt = now;
  job.mediaExpiresAt = 0;
  return true;
}

module.exports = { MEDIA_TTL_MS, jobMediaPaths, scheduleMediaExpiry, expireJobMedia };
