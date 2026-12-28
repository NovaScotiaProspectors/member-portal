const express = require('express');
const fs = require('fs/promises');
const path = require('path');
const cheerio = require('cheerio');

function registerPageRoutes(app, {
  publicDir,
  pagesDir,
  modulesDir,
  stylesDir,
  useSupabase,
  dataDriver,
  dataDir,
  supabase,
  requireMemberPage,
  requireAdminPage,
}) {
  app.get('/healthz', async (req, res) => {
    if (useSupabase) {
      return res.json({
        ok: true,
        dataDriver,
        storage: `supabase:${supabase.bucket}`,
        uptime: Math.round(process.uptime()),
      });
    }
    try {
      await fs.access(dataDir);
      res.json({ ok: true, dataDriver, dataDir, uptime: Math.round(process.uptime()) });
    } catch {
      res.status(503).json({ ok: false, error: `Data directory not writable: ${dataDir}` });
    }
  });

  app.get('/', (req, res) => res.sendFile(path.join(pagesDir, 'home.html')));
  app.get('/index.html', requireMemberPage, (req, res) => res.sendFile(path.join(pagesDir, 'index.html')));

  // Temporary, non-submitting UX preview for the isolated development service.
  // It uses the actual form markup and commodity controls, but no member
  // session, network requests, or submission code. Delete before merging.
  app.get('/project-form-preview', async (req, res) => {
    if (useSupabase || req.hostname !== 'nspa-portal-dev.onrender.com') {
      return res.sendStatus(404);
    }
    try {
      const [html, formScript, mapScript] = await Promise.all([
        fs.readFile(path.join(pagesDir, 'index.html'), 'utf8'),
        fs.readFile(path.join(modulesDir, 'script.js'), 'utf8'),
        fs.readFile(path.join(modulesDir, 'map.js'), 'utf8'),
      ]);
      const extract = (source, start, end) => {
        const a = source.indexOf(start);
        const b = source.indexOf(end, a + start.length);
        if (a < 0 || b < 0) throw new Error('Preview control source changed');
        return source.slice(a, b);
      };
      const controls = extract(formScript, "const primaryCommodity = document.getElementById", '// Pull the commodity + deposit-type options');
      const color = extract(mapScript, '    function projectCommodityColor', '    // Assign contrasting line patterns');
      const $ = cheerio.load(html);
      // Remove the real session, submission, map, and navigation scripts.
      $('script').remove();
      $('nav.site-nav').remove();
      $('title').text('Project submission form preview · NSPA');
      $('.subtitle').text('Development preview — no login required; nothing can be submitted or saved.');
      $('input, select, textarea, button').not('#primaryCommodity, #commodityBtn, #commoditySearch').attr('disabled', '');
      $('.stage-cards').attr('inert', '');
      $('#project').val('Example exploration project');
      $('#memberIdPill').text('Illustrative form only');
      $('#submit-btn').text('Submission disabled in preview');
      $('#tenure-entries-container').text('Tenure confirmation is disabled in this preview.');
      $('#depositEmpty').text('Deposit selection disabled in preview.');
      $('#commodityList').after('<div class="field full" style="margin-top:12px"><p class="form-hint">Example commodity codes only. The real form loads the official options.</p><p id="previewCommodityResult" style="display:flex;align-items:center;gap:10px;" role="status"><span id="previewCommoditySwatch" style="display:inline-block;width:18px;height:18px;border-radius:4px;border:1px solid #888;"></span><span id="previewCommodityText">Choose a primary commodity to see its map colour.</span></p></div>');
      $('.subtitle').after('<p class="form-hint"><a href="#primaryCommodity">Jump to the commodity selections</a></p>');
      const demo = `
        buildCommodities(['Ag','Au','Be','Co','Cu','Fe','Li','Mo','Ni','Pb','Sb','Sn','U','W','Zn','Coal','Gypsum','Limestone']);
        function updatePreview() {
          const primary = primaryCommodity.value;
          const ordered = primary ? [primary, ...selectedSecondaryCommodities()] : [];
          document.getElementById('previewCommoditySwatch').style.background = primary ? projectCommodityColor(ordered) : 'transparent';
          document.getElementById('previewCommodityText').textContent = primary
            ? 'Primary: ' + primary + ' · Saved order: ' + ordered.join(', ')
            : 'Choose a primary commodity to see its map colour.';
        }
        primaryCommodity.addEventListener('change', updatePreview);
        commodityList.addEventListener('change', updatePreview);
        updatePreview();
      `;
      $('body').append('<script>' + controls + '\n' + color + '\n' + demo + '</script>');
      res.setHeader('Cache-Control', 'no-store');
      // No network requests or form submissions permitted from the demo.
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'");
      res.type('html').send($.html());
    } catch (error) {
      console.error('project form preview:', error.message);
      res.status(500).send('The temporary project form preview could not be loaded.');
    }
  });


  for (const page of ['home.html', 'signup.html', 'complete-profile.html', 'membership.html', 'prices.html']) {
    app.get(`/${page}`, (req, res) => res.sendFile(path.join(pagesDir, page)));
  }

  app.get('/admin.html', requireAdminPage, (req, res) => res.sendFile(path.join(pagesDir, 'admin.html')));
  app.get('/dashboard.html', requireMemberPage, (req, res) => res.sendFile(path.join(pagesDir, 'dashboard.html')));
  app.get('/network.html', requireMemberPage, (req, res) => res.sendFile(path.join(pagesDir, 'network.html')));
  app.get('/map.html', (req, res) => res.sendFile(path.join(pagesDir, 'map.html')));

  for (const page of [
    'notifications.html', 'saved.html', 'events.html', 'activity.html',
    'project.html', 'search.html', 'compare.html', 'member.html', 'field.html',
    'claims.html',
  ]) {
    app.get(`/${page}`, requireMemberPage, (req, res) => res.sendFile(path.join(pagesDir, page)));
  }

  app.get('/sw.js', (req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Service-Worker-Allowed', '/');
    res.type('application/javascript');
    res.sendFile(path.join(publicDir, 'sw.js'));
  });

  app.use(express.static(publicDir, { index: false }));
  app.use('/modules', express.static(modulesDir, { index: false }));
  app.use('/styles', express.static(stylesDir, { index: false }));
}

module.exports = { registerPageRoutes };
