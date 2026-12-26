'use strict';

/** Strips image headers some CDNs put in front of MPEG-TS. Moved from routes/streamProxy.js. */
function createSegmentUncloakStream() {
  const { Transform } = require('stream');
  let buffered = Buffer.alloc(0);
  let stripping = true;

  return new Transform({
    transform(chunk, encoding, callback) {
      if (!stripping) {
        this.push(chunk);
        return callback();
      }

      buffered = Buffer.concat([buffered, chunk]);

      // Direct clean TS packet
      if (buffered.length >= 4 && buffered[0] === 0x47) {
        stripping = false;
        this.push(buffered);
        return callback();
      }

      // PNG cloaked TS (WatchFooty / sportsembed) - starts with \x89PNG
      if (buffered.length >= 4 && buffered[0] === 0x89 && buffered[1] === 0x50 && buffered[2] === 0x4e && buffered[3] === 0x47) {
        const iend = buffered.indexOf(Buffer.from('IEND'));
        if (iend >= 0 && iend + 8 <= buffered.length) {
          stripping = false;
          this.push(buffered.subarray(iend + 8));
          return callback();
        }
        return callback();
      }

      // RIFF / WEBP cloaked TS (Streamed.pk / TikTok CDN)
      if (buffered.length >= 12 && buffered[0] === 0x52 && buffered[1] === 0x49 && buffered[2] === 0x46 && buffered[3] === 0x46) {
        const exif = buffered.indexOf(Buffer.from('EXIF'));
        if (exif >= 0 && exif + 8 <= buffered.length) {
          stripping = false;
          this.push(buffered.subarray(exif + 8));
          return callback();
        }
        if (buffered.length >= 43 && buffered[42] === 0x47) {
          stripping = false;
          this.push(buffered.subarray(42));
          return callback();
        }
        return callback();
      }

      // General scan for TS 188-byte sync byte pattern (verify at least 2 consecutive sync points)
      for (let i = 0; i < Math.min(buffered.length, 65536); i++) {
        if (buffered[i] === 0x47 && i + 188 < buffered.length && buffered[i + 188] === 0x47) {
          if (i + 376 >= buffered.length || buffered[i + 376] === 0x47) {
            stripping = false;
            this.push(buffered.subarray(i));
            return callback();
          }
        }
      }

      // If more than 128KB collected without sync byte, pass through as-is
      if (buffered.length > 131072) {
        stripping = false;
        this.push(buffered);
        return callback();
      }

      callback();
    },
    flush(callback) {
      if (stripping && buffered.length > 0) {
        this.push(buffered);
      }
      callback();
    }
  });
}

module.exports = { createSegmentUncloakStream };
