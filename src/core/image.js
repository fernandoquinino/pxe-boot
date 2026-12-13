'use strict';
// Opens a disc image with the right reader: ISO 9660 for Linux ISOs, UDF for Windows ISOs.

const fs = require('fs');
const { IsoImage } = require('./iso9660');
const { UdfImage, hasUdf } = require('./udf');

function openImage(file) {
  const fd = fs.openSync(file, 'r');
  let udf = false;
  try {
    udf = hasUdf(fd);
  } finally {
    fs.closeSync(fd);
  }
  let iso = null;
  try {
    iso = new IsoImage(file);
  } catch (e) {
    if (!udf) throw e;
  }
  if (udf) {
    // Windows-style discs: the ISO 9660 part is only a stub ("README.TXT"); the real files are in UDF.
    const isoRootCount = iso ? iso.list('/').length : 0;
    if (!iso || isoRootCount < 3) {
      try {
        const u = new UdfImage(file);
        if (iso) iso.close();
        return u;
      } catch (e) {
        if (!iso) throw e;
      }
    }
  }
  return iso;
}

module.exports = { openImage };
