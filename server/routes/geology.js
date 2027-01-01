const { snapshotPath, identifySnapshot } = require('./geologySnapshot');
const path = require('node:path');
// Query only the two provincial polygon datasets already displayed on the map.
const BASE = 'https://fletcher.novascotia.ca/arcgis/rest/services';
const SOURCES = {
  bedrock: {
    path: 'geoscience/bedrockgeologyprovscale_new/MapServer/11',
    fields: 'UNIT_NAME,UNIT_DESC,AGE_DESC,AGE_MIN,AGE_MAX,TXT_LABEL,FORMATION,GROUP_,PARENT,TERRANE_CD',
  },
  surficial: {
    path: 'surficial/Surficial_Geology_Units/MapServer/16',
    fields: 'UNIT,UNIT_DESC,ORIGIN,THICKNESS,PERIOD,STAGE,GLACIATION,AGE_KA,UNIT_TYPE,TXT_LABEL,TOPOGRAPHY',
  },
};

function coordinate(value, min, max) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? number : null;
}

async function queryGeology(kind, lat, lng, fetchImpl = fetch) {
  const source = SOURCES[kind];
  const params = new URLSearchParams({
    where: '1=1',
    geometry: `${lng},${lat}`,
    geometryType: 'esriGeometryPoint',
    inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: source.fields,
    returnGeometry: 'false',
    f: 'json',
  });
  const response = await fetchImpl(`${BASE}/${source.path}/query?${params}`, {
    signal: AbortSignal.timeout(12000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Geology service HTTP ${response.status}`);
  const data = await response.json();
  if (data.error || !Array.isArray(data.features) ||
      data.features.some(feature => !feature.attributes || typeof feature.attributes !== 'object')) {
    throw new Error('Invalid response from provincial geology service');
  }
  return {
    units: data.features.map(feature => feature.attributes),
    truncated: Boolean(data.exceededTransferLimit),
  };
}

function registerGeologyRoutes(app, { fetchImpl = fetch } = {}) {
  app.get('/api/geology/:kind/snapshot', (req, res) => {
    if (!Object.hasOwn(SOURCES, req.params.kind)) return res.status(400).json({ error: 'Unknown geology layer.' });
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Type', 'application/geo+json');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(snapshotPath(req.params.kind));
  });
  app.get('/api/geology/:kind/licence', (req, res) => {
    if (!Object.hasOwn(SOURCES, req.params.kind)) return res.status(400).json({ error: 'Unknown geology layer.' });
    res.type('text/plain').sendFile(path.join(path.dirname(snapshotPath(req.params.kind)), req.params.kind + '-licence.txt'));
  });
  app.get('/api/geology/:kind', async (req, res) => {
    const kind = req.params.kind;
    if (!Object.hasOwn(SOURCES, kind)) {
      return res.status(400).json({ error: 'Unknown geology layer.' });
    }
    const lat = coordinate(req.query.lat, -90, 90);
    const lng = coordinate(req.query.lng, -180, 180);
    if (lat === null || lng === null) {
      return res.status(400).json({ error: 'Valid latitude and longitude are required.' });
    }
    try {
      const result = await identifySnapshot(kind, lat, lng);
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.json(result);
    } catch (error) {
      console.warn('geology identify:', kind, error.message);
      res.status(502).json({ error: 'Provincial geology data could not be retrieved. Please try again.' });
    }
  });
}

module.exports = { registerGeologyRoutes, queryGeology };
