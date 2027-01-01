const fs = require('node:fs/promises');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');

const directory = path.resolve(__dirname, '../../data/reference');
const kinds = new Set(['bedrock', 'surficial']);
const cache = new Map();
function snapshotPath(kind) {
  if (!kinds.has(kind)) throw new Error('Unknown geology kind');
  return path.join(directory, kind + '.geojson.gz');
}
function insideRing(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[i], [bx, by] = ring[j];
    if ((ay > y) !== (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}
function contains(poly, x, y) {
  return insideRing(poly[0], x, y) && !poly.slice(1).some(ring => insideRing(ring, x, y));
}
async function load(kind) {
  if (!cache.has(kind)) {
    const task = fs.readFile(snapshotPath(kind)).then(raw => {
      const data = JSON.parse(gunzipSync(raw));
      return data.features.map(f => {
        const polygons = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
        return { properties: f.properties, polygons: polygons.map(poly => {
          const bbox = [Infinity, Infinity, -Infinity, -Infinity];
          for (const [x,y] of poly[0]) {
            bbox[0]=Math.min(bbox[0],x); bbox[1]=Math.min(bbox[1],y);
            bbox[2]=Math.max(bbox[2],x); bbox[3]=Math.max(bbox[3],y);
          }
          return { poly, bbox };
        }) };
      });
    }).catch(error => { cache.delete(kind); throw error; });
    cache.set(kind, task);
  }
  return cache.get(kind);
}
async function identifySnapshot(kind, lat, lng) {
  const data = await load(kind);
  return { units: data.filter(f => f.polygons.some(({poly,bbox}) =>
    lng >= bbox[0] && lng <= bbox[2] && lat >= bbox[1] && lat <= bbox[3] && contains(poly,lng,lat)
  )).map(f => f.properties), truncated: false, source: 'snapshot' };
}
module.exports = { snapshotPath, identifySnapshot };
