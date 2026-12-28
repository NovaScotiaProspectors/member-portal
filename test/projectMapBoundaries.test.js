const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../public/src/modules/map.js'), 'utf8');
// Run the production helper definitions without bootstrapping the browser.
const functions = source.slice(source.indexOf('    function projectCommodityColor'), source.indexOf('    // Below this zoom'));
const { projectBoundaryStyles, projectLabelAnchor, boundarySample } = vm.runInNewContext(
  functions + '\n({ projectBoundaryStyles, projectLabelAnchor, boundarySample })'
);
const rect = (x1, y1, x2, y2) => [[x1,y1],[x2,y1],[x2,y2],[x1,y2],[x1,y1]];
const geo = (coordinates, type = 'Polygon') => ({ type: 'FeatureCollection', features: [
  { type:'Feature', properties:{}, geometry:{type, coordinates} },
] });
const project = (id, bbox, commodity = 'Au') => ({
  id, title: id, commodities: [commodity], bbox,
  tenures: [{ geojson: geo([rect(...bbox)]) }],
});

test('adjacent gold projects retain identical gold colour and get distinct patterns and fills', () => {
  const a=project('A',[-63,45,-62.98,45.02]);
  const b=project('B',[-62.98,45,-62.96,45.02]);
  const c=project('C',[-62.96,45,-62.94,45.02]);
  const d=project('D',[-62.98,45,-62.96,45.02],'Cu');
  const distant=project('E',[-65,44,-64.98,44.02]);
  const styles=projectBoundaryStyles([a,b,c,d,distant]);
  assert.equal(styles.get('A').color,'#FFD700');
  assert.equal(styles.get('B').color,'#FFD700');
  assert.notEqual(styles.get('A').dashArray,styles.get('B').dashArray);
  assert.notEqual(styles.get('B').dashArray,styles.get('C').dashArray);
  assert.notEqual(styles.get('A').fillOpacity,styles.get('B').fillOpacity);
  assert.equal(styles.get('D').color,'#E67E22');
  assert.equal(styles.get('D').index,0);
  assert.equal(styles.get('E').index,0);
  assert.match(boundarySample(styles.get('B')), /repeating-linear-gradient/);
  assert.equal(boundarySample(styles.get('A')), '#FFD700');
});

test('patterns are independent of project sorting and grouped commodity codes', () => {
  const a=project('A',[-63,45,-62.98,45.02],'Pb');
  const b=project('B',[-62.98,45,-62.96,45.02],'Zn');
  const first=projectBoundaryStyles([a,b]);
  const second=projectBoundaryStyles([b,a]);
  assert.equal(first.get('A').color,first.get('B').color);
  assert.notEqual(first.get('A').index,first.get('B').index);
  assert.equal(first.get('A').index,second.get('A').index);
  assert.equal(first.get('B').index,second.get('B').index);
});

test('label anchor uses the largest disconnected claim, not the midpoint between claims', () => {
  const p={tenures:[{geojson:geo([rect(-65,44,-64.99,44.01)])},
    {geojson:geo([rect(-63,45,-62.94,45.06)])}]};
  const [lat,lng] = projectLabelAnchor(p);
  assert.ok(lat > 45 && lat < 45.06);
  assert.ok(lng > -63 && lng < -62.94);
});

test('label anchor avoids holes and supports multipolygons', () => {
  const p={tenures:[{geojson:geo([
    [rect(-63,45,-62.96,45.04),rect(-62.99,45.005,-62.97,45.035)],
    [rect(-64,44,-63.99,44.01)]
  ], 'MultiPolygon')}]};
  const [lat,lng]=projectLabelAnchor(p);
  assert.ok(lat > 45 && lat < 45.04 && lng > -63 && lng < -62.96);
  assert.ok(!(lat > 45.005 && lat < 45.035 && lng > -62.99 && lng < -62.97));
  assert.equal(projectLabelAnchor({tenures:[]}),null);
});

// Exercise the actual browser module with controlled map and DOM interfaces,
// including render, project hover/selection and zoom events. No member data.
test('map renders two same commodity claims, preserves styles on hover and toggles labels by zoom', async () => {
  const projects=[project('A',[-63,45,-62.98,45.02]),project('B',[-62.98,45,-62.96,45.02])];
  projects.forEach(p=>Object.assign(p,{center:[(p.bbox[0]+p.bbox[2])/2,(p.bbox[1]+p.bbox[3])/2],county:'Test',depositTypes:[],status:'Approved',tenureNumbers:[]}));
  const nodes=new Map();
  const node=id=>{
    if(!nodes.has(id))nodes.set(id,{
      value:id==='fSort'?'newest':'',dataset:{},style:{},classList:{toggle(){}},
      addEventListener(){}, querySelector(){return {}},querySelectorAll(){return []},appendChild(){},setAttribute(){},
    });
    return nodes.get(id);
  };
  const document={documentElement:{},body:{classList:{toggle(){return false}}},getElementById:node,
    querySelectorAll(){return []},createElement(){return {}},addEventListener(){}};
  const evented=()=>({events:{},on(e,fn){this.events[e]=fn;return this;},fire(e,d={}){this.events[e]?.(d);return this;}});
  const group=()=>Object.assign(evented(),{
    children:[],addLayer(l){this.children.push(l);return this;},clearLayers(){this.children=[];return this;},
    getLayers(){return this.children;},eachLayer(fn){this.children.forEach(fn);return this;},
    addTo(m){m.layers.add(this);return this;},bringToFront(){this.front=true;return this;},bringToBack(){return this;},
    bindPopup(){return this;},bindTooltip(){return this;},
  });
  const map=Object.assign(evented(),{layers:new Set(),zoom:11,setView(){return this;},getZoom(){return this.zoom;},
    hasLayer(l){return this.layers.has(l);},removeLayer(l){this.layers.delete(l);return this;},
    getSize(){return {x:1000,y:750}},latLngToContainerPoint(ll){return {x:(ll[1]+63)*12000+150,y:(ll[0]-45)*12000+150}},
    fitBounds(){},once(){},flyToBounds(){},invalidateSize(){}});
  const groups=[];
  const L={map:()=>map,control:{zoom:()=>({addTo(){}})},featureGroup(){const g=group();groups.push(g);return g;},
    layerGroup:group,markerClusterGroup:group,divIcon:options=>options,marker:(latlng,options)=>({latlng,options,bindPopup(){return this;}}),
    geoJSON(data,options){
      const feat=data.features[0], layer={feature:feat,style:{...options.style},setStyle(next){Object.assign(this.style,next)}};
      return group().addLayer(layer);
    },
    latLngBounds(){return {extend(){return this;},getSouthWest(){},getNorthEast(){},isValid(){return true;}}}};
  const NSPA={esc:s=>String(s??'').replace(/</g,'&lt;').replace(/>/g,'&gt;'),
    api:async url=>url==='/api/projects/map'?{projects}:url==='/api/projects/filters'?{}:{available:true,count:1,occurrenceCount:1},
    showToast(){},debounce:f=>f,getSession:async()=>({}),favoriteButton(){},toggleFavorite(){}};
  const window={NSPAMapLayers:{baseLayers:[{id:'dark',label:'Dark',make:group}],overlays:[],
    installGeologyIdentify(){}}};
  await vm.runInNewContext(source,{L,NSPA,window,document,Map,Set,Number,Math,URLSearchParams,setTimeout,
    getComputedStyle:()=>({getPropertyValue:()=>''})});
  const polygon=groups[0], a=polygon.children[0], b=polygon.children[1];
  const styleA=a.children[0].children[0].style,styleB=b.children[0].children[0].style;
  assert.equal(styleA.color,styleB.color);
  assert.notEqual(styleA.dashArray,styleB.dashArray);
  const dash=styleB.dashArray;
  b.fire('mouseover');
  assert.equal(styleB.weight,4);
  assert.equal(styleB.dashArray,dash);
  b.fire('mouseout');
  assert.equal(styleB.weight,2.5);
  b.fire('popupopen');
  assert.equal(styleB.weight,4);
  b.fire('popupclose');
  assert.equal(styleB.weight,2.5);
  assert.match(node('zoomHint').textContent,/Outline patterns/);
  assert.match(node('mapProjectList').innerHTML,/Long dashed claim outline/);
  map.zoom=12; map.fire('zoomend');
  const labels=[...map.layers].find(l=>l.children?.some(c=>c.options?.icon?.className==='project-area-label-icon'));
  assert.ok(labels);assert.equal(labels.children.length,2);
  assert.ok(labels.children.every(m=>m.options.interactive===false && m.options.keyboard===false));
  map.zoom=10;map.fire('zoomend');
  assert.equal(map.hasLayer(labels),false);
  assert.equal(map.hasLayer(polygon),false);
  assert.equal(node('zoomHint').textContent,'Zoom in for claim boundaries');
});

test('synthetic preview can only be enabled on the development hostname', () => {
  const demoSource = source.slice(source.indexOf('    const isBoundaryDemo ='), source.indexOf('    let projects = [];'));
  const evaluate = (hostname, search) => vm.runInNewContext(
    demoSource + '\n({ isBoundaryDemo, projects: boundaryDemoProjects() })',
    { window: { location: { hostname, search } }, URLSearchParams }
  );
  const demo = evaluate('nspa-portal-dev.onrender.com', '?demo=adjacent-projects');
  assert.equal(demo.isBoundaryDemo, true);
  assert.ok(demo.projects.every(p => p.id.startsWith('DEMO-') && p.description.includes('Synthetic')));
  assert.equal(evaluate('nspa-member-portal.onrender.com', '?demo=adjacent-projects').isBoundaryDemo, false);
  assert.equal(evaluate('nspa-portal-dev.onrender.com', '').isBoundaryDemo, false);
});
