function registerMineralOccurrenceRoutes(app, { mineralOccurrences }) {
  app.get('/api/mineral-occurrences/meta', async (req, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      res.json(await mineralOccurrences.getMetadata());
    } catch (error) {
      console.error('mineral occurrences meta:', error.message);
      res.json({
        available: false,
        count: 0,
        hint: 'Provincial mineral occurrences temporarily unavailable',
      });
    }
  });

  app.get('/api/mineral-occurrences', async (req, res) => {
    try {
      const data = await mineralOccurrences.loadMineralOccurrences();
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.json(data);
    } catch (error) {
      console.error('mineral occurrences:', error.message);
      res.status(503).json({ error: 'Provincial mineral occurrences are temporarily unavailable.' });
    }
  });
}

module.exports = { registerMineralOccurrenceRoutes };
