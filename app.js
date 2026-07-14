// Global state variables
let rawData = [];
let filteredData = [];
let metadata = {};
let map;
let activeView = 'mva'; // 'mva', 'other', 'all'
let analysisChartInstance = null;

// Map layers
let currentLayerName = 'heatmap'; // default layer
let heatmapLayer = null;
let netKdeLayer = null;
let junctionsLayer = null;
let hotspotsLayer = null;

// Store json data for the dynamic table
let baseJunctions = [];
let baseHotspots = [];
let junctionsData = [];
let hotspotsData = [];

// Chart instances (to destroy before recreating)
let trendChartInstance = null;
let triageChartInstance = null;
let kpiChartInstance = null;
let doaChartInstance = null;
let doaLocationChartInstance = null;

// Facility detection helper
function isFacility(loc) {
    if (!loc) return false;
    loc = loc.toUpperCase();
    const keywords = ['HOSPITAL', 'HOSP ', 'HOSP.', ' KK ', 'KKIA', 'KLINIK KESIHATAN', 'KLINIK KOMUNITI', 'POLIKLINIK', 'KLINIK', 'PMC', 'HSB', 'KMC'];
    if (loc.startsWith('KK ') || loc.startsWith('KKIA ')) return true;
    return keywords.some(kw => loc.includes(kw));
}

const EXCLUDED_CODES = [
    'STD018 - INTERFACILITY TRANSFER (IFC)',
    'STD001 - DUPLICATE EVENT',
    'STD005 - CANCEL AMBULANCE',
    'STD017 - UNVERIFIED CALL',
    'STD012 - STAND DOWN',
    'UJI - TEST CALL (UJIAN)',
    'STD009 - CALL CARD CREATED IN ERROR',
    'STD013 - PRANK CALL'
];

// Initialize app when DOM is fully loaded
document.addEventListener('DOMContentLoaded', () => {
    initMap();
    setupEventListeners();
    loadDashboardData();
});

// 1. Map Initialization
function initMap() {
    // Center of Kedah, Malaysia
    map = L.map('map-container').setView([5.90, 100.60], 9.5);
    
    // Add base CartoDB Positron tile layer (premium light)
    L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(map);
    
    // Create layer groups
    junctionsLayer = L.layerGroup();
    hotspotsLayer = L.layerGroup();
}

// 2. Data Loading & Compilation
async function loadDashboardData() {
    try {
        // Load metadata JSON
        const metaRes = await fetch('metadata.json');
        if (metaRes.ok) {
            metadata = await metaRes.json();
            initStaticCharts(metadata);
        }
        
        // Load spatial analysis data files
        loadSpatialData();
        
        // Load CSV data — from Google Sheets (published) or local fallback
        // ──────────────────────────────────────────────────────────────
        // TO USE GOOGLE SHEETS: Replace the empty string below with your
        // published Google Sheets CSV URL. Get it from:
        //   File → Share → Publish to web → CSV → Copy link
        // Example: 'https://docs.google.com/spreadsheets/d/e/2PACX-.../pub?output=csv'
        // ──────────────────────────────────────────────────────────────
        // To host on GitHub with a large dataset, upload the CSV to Google Sheets, 
        // click 'File > Share > Publish to web', select 'CSV', and paste the link below:
        const GOOGLE_SHEETS_CSV_URL = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vSWmR4d23FKXNnQI3VA6mAR_aXHTvduAsMbRYSh3v_qhm1z4_5qgZ30dDY66sgNo0Gi30zliDPVXQYY/pub?gid=1217716905&single=true&output=csv'; 
        // ──────────────────────────────────────────────────────────────
        
        let csvText = null;
        
        if (GOOGLE_SHEETS_CSV_URL) {
            // Fetch from Google Sheets
            try {
                const gsRes = await fetch(GOOGLE_SHEETS_CSV_URL);
                if (gsRes.ok) {
                    csvText = await gsRes.text();
                    console.log('✅ Loaded data from Google Sheets URL');
                }
            } catch (e) {
                console.warn('⚠️ Google Sheets fetch failed, trying local fallback...', e);
            }
        }
        
        // Fallback: local CSV files
        if (!csvText) {
            try {
                const csvRes = await fetch('combined_myecalls_2024_geocoded.csv');
                if (csvRes.ok) {
                    csvText = await csvRes.text();
                    console.log('✅ Loaded data from local geocoded CSV');
                } else {
                    const fallbackRes = await fetch('combined_myecalls_2024.csv');
                    if (fallbackRes.ok) {
                        csvText = await fallbackRes.text();
                        console.log('✅ Loaded data from local combined CSV fallback');
                    }
                }
            } catch (e) {
                console.error("Local fetch failed:", e);
            }
        }
        
        if (csvText) {
            rawData = d3.csvParse(csvText);
        }
        
        if (rawData.length > 0) {
            // Basic preprocessing on JS side
            rawData.forEach(row => {
                row.Clean_Response_Time = row.Final_Response_Time_m ? parseFloat(row.Final_Response_Time_m) : NaN;
                row.KPI_Met = row.Clean_Response_Time <= 15.0;
                row.Clean_District = row['District / Area'] ? row['District / Area'].trim().toUpperCase() : 'UNKNOWN';
                row.Clean_Outcome = row['Classification Code'] ? row['Classification Code'].trim().toUpperCase() : 'UNKNOWN';
                row.Is_Facility = isFacility(row['Event Location']);
                
                // Identify MVA
                let chiefComp = row['Chief Complaint'] ? row['Chief Complaint'].toUpperCase() : '';
                row.Is_MVA = chiefComp.includes('29. TRAFFIC');
                
                // Clean Triage
                let triage = row['Triage Code'] ? row['Triage Code'].trim().toUpperCase() : 'UNKNOWN';
                if (triage.includes('RED') || triage.includes('CRITICAL')) row.Clean_Triage = 'RED';
                else if (triage.includes('YELLOW')) row.Clean_Triage = 'YELLOW';
                else if (triage.includes('GREEN')) row.Clean_Triage = 'GREEN';
                else row.Clean_Triage = 'OTHERS';
                
                // Identify Non-Emergencies (IFC, Duplicates, Tests, Canceled)
                row.Is_NonEmergency = row.Is_Facility || EXCLUDED_CODES.includes(row.Clean_Outcome);
            });
            

            
            // Calculate and display geocoding progress dynamically on valid emergency calls
            const totalToGeocode = rawData.length;
            const geocodedCount = rawData.filter(row => row.Latitude && row.Longitude).length;
            updateGeocodingProgressBadge(geocodedCount, totalToGeocode);
            
            // Populate select box filters
            populateFilters(rawData);
            
            // Perform initial filtering and metric calculations
            applyFilters();
        }
    } catch (e) {
        console.error("Error loading dashboard data:", e);
    }
}

// Update geocoding progress indicator
function updateGeocodingProgressBadge(geocoded, total) {
    const badge = document.getElementById("geocoding-progress");
    const pct = ((geocoded / total) * 100).toFixed(1);
    badge.innerHTML = `<span class="pulse-dot"></span> Geocoding: ${pct}% Resolved (${geocoded.toLocaleString()} / ${total.toLocaleString()})`;
}

// 3. Load Spatial Analysis Data Layers
async function loadSpatialData() {
    try {
        // A. Heatmap is now generated dynamically from filteredData in updateHeatmap()
        
        // B. Load Road Density for NetKDE
        const netKdeRes = await fetch('road_density.geojson');
        if (netKdeRes.ok) {
            const geojson = await netKdeRes.json();
            
            // Style function for road segments based on NetKDE density
            netKdeLayer = L.geoJSON(geojson, {
                style: function(feature) {
                    const density = feature.properties.density;
                    let color = '#10b981'; // low: green
                    let weight = 3;
                    if (density > 200) { color = '#ef4444'; weight = 6; } // high: red
                    else if (density > 50) { color = '#f59e0b'; weight = 4.5; } // medium: orange
                    
                    return {
                        color: color,
                        weight: weight,
                        opacity: 0.85
                    };
                },
                onEachFeature: function(feature, layer) {
                    layer.bindPopup(`
                        <div style="font-family:'Inter',sans-serif;font-size:12px;">
                            <strong>Road Name:</strong> ${feature.properties.name}<br>
                            <strong>Highway Type:</strong> ${feature.properties.highway}<br>
                            <strong>Collisions:</strong> ${feature.properties.collisions}<br>
                            <strong>Collision Density:</strong> ${feature.properties.density.toFixed(1)} / km
                        </div>
                    `);
                }
            });
        }
        
        // C. Load Junctions for Buffering (Base Geometry)
        const juncRes = await fetch('junctions.json');
        if (juncRes.ok) {
            baseJunctions = await juncRes.json();
        }
        
        // D. Load Spatial Autocorrelation Gi* Hotspots (Base Geometry)
        const hotspotsRes = await fetch('hotspots.json');
        if (hotspotsRes.ok) {
            baseHotspots = await hotspotsRes.json();
        }
    } catch (e) {
        console.error("Error loading spatial JSON files:", e);
    }
}

// 4. Setup Event Listeners
function setupEventListeners() {
    // Select filter changes
    document.getElementById('month-filter').addEventListener('change', applyFilters);
    document.getElementById('district-filter').addEventListener('change', applyFilters);
    document.getElementById('triage-filter').addEventListener('change', applyFilters);
    document.getElementById('outcome-filter').addEventListener('change', applyFilters);
    
    // View Tab selector buttons
    const tabButtons = document.querySelectorAll('.view-tab');
    tabButtons.forEach(btn => {
        btn.addEventListener('click', (e) => {
            tabButtons.forEach(b => b.classList.remove('active'));
            e.target.classList.add('active');
            activeView = e.target.getAttribute('data-view');
            applyFilters();
        });
    });
    
    // Map Layer selector buttons
    const mapButtons = document.querySelectorAll('#map-layer-selector .map-btn');
    mapButtons.forEach(btn => {
        btn.addEventListener('click', (e) => {
            mapButtons.forEach(b => b.classList.remove('active'));
            e.target.classList.add('active');
            
            const targetLayer = e.target.getAttribute('data-layer');
            toggleMapLayer(targetLayer);
        });
    });

    // Analytics Dropdowns
    document.getElementById('crosstab-selector').addEventListener('change', (e) => {
        updateCrosstab(filteredData, e.target.value);
    });
    document.getElementById('analysis-chart-selector').addEventListener('change', (e) => {
        updateAnalysisChart(filteredData, e.target.value);
    });
}

// Layer interpretation guide content definitions
const LAYER_GUIDES = {
    heatmap: `
        <p><strong>Kernel Density Estimation (KDE)</strong> smooths individual incident points into a continuous surface. Darker/warmer colours indicate a higher concentration of emergency calls per unit area.</p>
        <ul>
            <li><span class="guide-colour hot"></span> <strong>Red / Dark zones</strong> — High-density clusters; these are the most frequent incident areas.</li>
            <li><span class="guide-colour warm"></span> <strong>Orange / Yellow zones</strong> — Moderate density; secondary risk corridors.</li>
            <li><span class="guide-colour cool"></span> <strong>Green / Blue zones</strong> — Low density; isolated incidents.</li>
        </ul>
        <p class="guide-tip">💡 <em>Use this layer to identify broad geographic hotspots — where should ambulance pre-positioning be prioritised?</em></p>
    `,
    netkde: `
        <p><strong>Network Kernel Density Estimation (NetKDE)</strong> constrains the density estimation to the actual <strong>road network</strong> rather than spreading it across open terrain. This reveals which <em>road segments</em> carry the highest incident density.</p>
        <ul>
            <li><span class="guide-colour netkde-high"></span> <strong>Red / Orange lines</strong> — Road segments with the highest crash density; these corridors need engineering interventions (speed management, lighting, barriers).</li>
            <li><span class="guide-colour netkde-low"></span> <strong>Blue / Purple lines</strong> — Lower-density road segments; less frequent but still incident-prone.</li>
        </ul>
        <p class="guide-tip">💡 <em>NetKDE is the most accurate method for road safety analysis because accidents occur <strong>on roads</strong>, not in open fields. Compare with KDE to see how terrain-based smoothing can mislead.</em></p>
    `,
    junctions: `
        <p><strong>Intersection / Junction Buffering</strong> identifies road intersections where multiple incidents cluster within a defined radius (typically 50–100m). Each junction is buffered with a circle, and the number of incidents inside the buffer is counted.</p>
        <ul>
            <li><span class="guide-colour junction-dot"></span> <strong>Blue dots</strong> — Identified dangerous junctions with ≥ 3 incidents in the buffer zone.</li>
            <li><span class="guide-colour buffer-zone"></span> <strong>Red translucent circles</strong> — The 100m buffer zone around each junction.</li>
        </ul>
        <p class="guide-tip">💡 <em>Junctions are the #1 conflict zone for road traffic collisions. Use this layer to recommend traffic calming, roundabouts, or signal phasing improvements at specific intersections.</em></p>
    `,
    autocorr: `
        <p><strong>Getis-Ord Gi* Spatial Autocorrelation</strong> is a statistical test that identifies locations where incident clustering is <em>statistically significant</em> (not random). Only clusters passing the <strong>95% confidence threshold</strong> (z ≥ 1.96) are shown.</p>
        <ul>
            <li><span class="guide-colour significant"></span> <strong>Purple markers</strong> — Statistically significant hotspots (p &lt; 0.05); incident clustering here is <strong>not due to chance</strong>.</li>
            <li><span class="guide-colour nonsignificant"></span> <strong>Absent areas</strong> — Locations where clustering does not reach statistical significance.</li>
        </ul>
        <p class="guide-tip">💡 <em>This is the gold standard for evidence-based reporting. Only Gi*-significant zones should be classified as confirmed high-risk areas in official reports and policy recommendations.</em></p>
    `
};

// Toggle active GIS layers
function toggleMapLayer(layerName) {
    if (currentLayerName === layerName) return;
    
    // Remove current layer
    if (currentLayerName === 'heatmap' && heatmapLayer) map.removeLayer(heatmapLayer);
    if (currentLayerName === 'netkde' && netKdeLayer) map.removeLayer(netKdeLayer);
    if (currentLayerName === 'junctions' && junctionsLayer) map.removeLayer(junctionsLayer);
    if (currentLayerName === 'autocorr' && hotspotsLayer) map.removeLayer(hotspotsLayer);
    
    // Add target layer
    if (layerName === 'heatmap' && heatmapLayer) heatmapLayer.addTo(map);
    if (layerName === 'netkde' && netKdeLayer) netKdeLayer.addTo(map);
    if (layerName === 'junctions' && junctionsLayer) junctionsLayer.addTo(map);
    if (layerName === 'autocorr' && hotspotsLayer) hotspotsLayer.addTo(map);
    
    currentLayerName = layerName;
    
    // Update the interpretation guide panel
    const guideContent = document.getElementById('layer-guide-content');
    if (guideContent && LAYER_GUIDES[layerName]) {
        guideContent.innerHTML = LAYER_GUIDES[layerName];
    }
}

// 5. Filter Select Population
function populateFilters(data) {
    const districtSelect = document.getElementById('district-filter');
    const outcomeSelect = document.getElementById('outcome-filter');
    
    // Extract unique districts
    const districts = [...new Set(data.map(row => row.Clean_District))].sort();
    districts.forEach(d => {
        if (d && d !== 'UNKNOWN') {
            const opt = document.createElement('option');
            opt.value = d;
            opt.textContent = d;
            districtSelect.appendChild(opt);
        }
    });
    
    // Extract unique outcomes
    const outcomes = [...new Set(data.map(row => row.Clean_Outcome))].sort();
    outcomes.forEach(o => {
        if (o && o !== 'UNKNOWN') {
            const opt = document.createElement('option');
            opt.value = o;
            opt.textContent = o;
            outcomeSelect.appendChild(opt);
        }
    });
}

// 6. Filtering & KPI Calculations (Client-side)
function applyFilters() {
    const selectedMonth = document.getElementById('month-filter').value;
    const selectedDistrict = document.getElementById('district-filter').value;
    const selectedTriage = document.getElementById('triage-filter').value;
    const selectedOutcome = document.getElementById('outcome-filter').value;
    
    // Filter raw data array
    filteredData = rawData.filter(row => {
        // Apply view filter (MVA/Other/All/Non-Emergency/Total)
        if (activeView === 'mva' && (!row.Is_MVA || row.Is_NonEmergency)) return false;
        if (activeView === 'other' && (row.Is_MVA || row.Is_NonEmergency)) return false;
        if (activeView === 'all' && row.Is_NonEmergency) return false;
        if (activeView === 'non-emergency' && !row.Is_NonEmergency) return false;
        // if activeView === 'total', we don't filter anything out based on emergency status

        // Apply UI dropdown filters
        if (selectedMonth !== 'ALL' && row.Month_Name !== selectedMonth) return false;
        if (selectedDistrict !== 'ALL' && row.Clean_District !== selectedDistrict) return false;
        if (selectedTriage !== 'ALL' && row.Clean_Triage !== selectedTriage) return false;
        if (selectedOutcome !== 'ALL' && row.Clean_Outcome !== selectedOutcome) return false;
        
        return true;
    });
    
    updateKPIs(filteredData);
    updateDescriptiveStats(filteredData);
    updateHeatmap(filteredData);
    updateDynamicSpatialLayers(filteredData);
    updateSpatialTable();
    updateInteractiveCharts(filteredData);
    updateCrosstab(filteredData, document.getElementById('crosstab-selector').value);
    updateAnalysisChart(filteredData, document.getElementById('analysis-chart-selector').value);
}

// Calculate and render KPIs on UI
function updateKPIs(data) {
    const totalCalls = data.length;
    
    // Filter response time outliers
    const validRt = data.filter(row => row.Clean_Response_Time >= 0 && row.Clean_Response_Time <= 180);
    
    // Median calculation
    let medianVal = 'N/A';
    let kpiVal = 'N/A';
    
    if (validRt.length > 0) {
        const sortedRt = validRt.map(row => row.Clean_Response_Time).sort((a, b) => a - b);
        const mid = Math.floor(sortedRt.length / 2);
        const median = sortedRt.length % 2 !== 0 ? sortedRt[mid] : (sortedRt[mid - 1] + sortedRt[mid]) / 2;
        medianVal = `${median.toFixed(1)} min`;
        
        const kpiMetCount = validRt.filter(row => row.KPI_Met).length;
        const kpiPercent = (kpiMetCount / validRt.length) * 100;
        kpiVal = `${kpiPercent.toFixed(2)}%`;
    }
    
    // Counts
    const whiteTags = data.filter(row => row.Clean_Outcome.includes('WHITE TAG')).length;
    const redTriage = data.filter(row => row.Clean_Triage === 'RED').length;
    const traumaCases = data.filter(row => row['Case Category'] && row['Case Category'].toUpperCase().includes('TRAUMA')).length;
    
    // Update DOM
    document.querySelector('#kpi-total .kpi-value').textContent = totalCalls.toLocaleString();
    document.querySelector('#kpi-response .kpi-value').textContent = medianVal;
    document.querySelector('#kpi-compliance .kpi-value').textContent = kpiVal;
    document.querySelector('#kpi-doa .kpi-value').textContent = whiteTags.toLocaleString();
    document.querySelector('#kpi-red .kpi-value').textContent = redTriage.toLocaleString();
    document.querySelector('#kpi-trauma .kpi-value').textContent = traumaCases.toLocaleString();
}

// Dynamic Heatmap Generation
function updateHeatmap(data) {
    if (heatmapLayer) {
        map.removeLayer(heatmapLayer);
    }
    
    // Find the peak point density to scale the heatmap correctly (prevents it from being completely red)
    const coordCounts = {};
    let maxDensity = 1;
    
    const validData = data.filter(row => row.Latitude && row.Longitude);
    validData.forEach(row => {
        const lat = parseFloat(row.Latitude);
        const lon = parseFloat(row.Longitude);
        // Group points roughly within ~10 meters (4 decimal places)
        const key = `${lat.toFixed(4)},${lon.toFixed(4)}`;
        coordCounts[key] = (coordCounts[key] || 0) + 1;
        if (coordCounts[key] > maxDensity) maxDensity = coordCounts[key];
    });
    
    const heatPoints = validData.map(row => [parseFloat(row.Latitude), parseFloat(row.Longitude), 1.0]);
    
    // Set 'max' to ~60% of the highest density spot so hotspots pop, but the whole map doesn't turn red
    const dynamicMax = Math.max(10, maxDensity * 0.6);
        
    heatmapLayer = L.heatLayer(heatPoints, {
        radius: 18,
        blur: 20,
        maxZoom: 15,
        max: dynamicMax,
        gradient: {0.3: 'blue', 0.5: 'cyan', 0.7: 'lime', 0.85: 'yellow', 1.0: 'red'}
    });
    
    if (currentLayerName === 'heatmap') {
        heatmapLayer.addTo(map);
    }
}

// 7. Update Spatial Findings Table
function updateSpatialTable() {
    const selector = document.getElementById('spatial-table-selector');
    if (!selector) return;
    const mode = selector.value;
    
    if (mode === 'locations') {
        renderLocationsTable(filteredData);
    } else if (mode === 'hotspots') {
        renderGiHotspotsTable(hotspotsData);
    } else if (mode === 'junctions') {
        renderJunctionsTable(junctionsData);
    }
}

function renderLocationsTable(data) {
    const tableBody = document.querySelector('#hotspots-table tbody');
    tableBody.innerHTML = '';
    
    // Update headers
    document.querySelector('#hotspots-table thead').innerHTML = `
        <tr><th>Rank</th><th>Event Location</th><th>Calls</th><th>DOA</th><th>RED</th><th>Peak Time</th></tr>
    `;
    
    // Aggregate per-location stats
    const locationStats = {};
    data.forEach(row => {
        const loc = row['Event Location'] ? row['Event Location'].trim().toUpperCase() : 'UNKNOWN';
        if (!locationStats[loc]) locationStats[loc] = { calls: 0, doa: 0, red: 0, lat: null, lon: null, hours: {} };
        locationStats[loc].calls += 1;
        if (row.Clean_Outcome.includes('WHITE TAG')) locationStats[loc].doa += 1;
        if (row.Clean_Triage === 'RED') locationStats[loc].red += 1;
        
        // Track hours
        if (row['Call Created']) {
            const hr = row['Call Created'].substring(0, 2);
            if (hr) {
                locationStats[loc].hours[hr] = (locationStats[loc].hours[hr] || 0) + 1;
            }
        }
        
        if (!locationStats[loc].lat && row.Latitude && row.Longitude) {
            locationStats[loc].lat = parseFloat(row.Latitude);
            locationStats[loc].lon = parseFloat(row.Longitude);
        }
    });
    
    // Calculate risk score
    const locationRanked = Object.entries(locationStats).map(([loc, s]) => {
        // Find Peak Hour
        let peakHour = "N/A";
        if (Object.keys(s.hours).length > 0) {
            let maxH = 0;
            let topHours = [];
            for (const [h, count] of Object.entries(s.hours)) {
                if (count > maxH) {
                    maxH = count;
                    topHours = [h];
                } else if (count === maxH) {
                    topHours.push(h);
                }
            }
            // Show up to 2 tied peak hours
            peakHour = topHours.slice(0, 2).map(h => `${h}:00`).join(', ');
        }
        
        return {
            loc, calls: s.calls, doa: s.doa, red: s.red, lat: s.lat, lon: s.lon, peakHour,
            risk: (s.doa * 5) + (s.red * 2) + (s.calls * 0.1)
        };
    });
    
    locationRanked.sort((a, b) => b.risk - a.risk);
    const top15 = locationRanked.slice(0, 15);
    
    top15.forEach((item, idx) => {
        const tr = document.createElement('tr');
        if (item.lat && item.lon) {
            tr.classList.add('clickable-row');
            tr.onclick = () => focusMapOn(item.lat, item.lon);
            tr.title = "Click to view on map";
        }
        
        tr.innerHTML = `
            <td>${idx + 1}</td>
            <td><strong>${item.loc}</strong></td>
            <td>${item.calls}</td>
            <td style="color:var(--accent-red); font-weight:bold;">${item.doa}</td>
            <td style="color:var(--triage-red); font-weight:bold;">${item.red}</td>
            <td><span class="risk-badge" style="background:#e2e8f0; color:#334155;">🕒 ${item.peakHour}</span></td>
        `;
        tableBody.appendChild(tr);
    });
    
    updateRiskSummary(locationRanked);
}

function renderGiHotspotsTable(data) {
    const tableBody = document.querySelector('#hotspots-table tbody');
    tableBody.innerHTML = '';
    
    document.querySelector('#hotspots-table thead').innerHTML = `
        <tr><th>Rank</th><th>Coordinates (Lat, Lon)</th><th>Collisions</th><th>Z-Score</th><th>Confidence</th></tr>
    `;
    
    data.forEach((item, idx) => {
        const tr = document.createElement('tr');
        tr.classList.add('clickable-row');
        tr.onclick = () => focusMapOn(item.lat, item.lon);
        tr.title = "Click to view on map";
        
        tr.innerHTML = `
            <td>${idx + 1}</td>
            <td><strong>${item.lat.toFixed(5)}, ${item.lon.toFixed(5)}</strong></td>
            <td>${item.count}</td>
            <td>${item.zscore.toFixed(2)}</td>
            <td style="color:var(--accent-red); font-weight:bold;">${item.confidence}</td>
        `;
        tableBody.appendChild(tr);
    });
}

function renderJunctionsTable(data) {
    const tableBody = document.querySelector('#hotspots-table tbody');
    tableBody.innerHTML = '';
    
    document.querySelector('#hotspots-table thead').innerHTML = `
        <tr><th>Rank</th><th>Junction Location Name</th><th>Buffer Collisions</th></tr>
    `;
    
    data.forEach((item, idx) => {
        const name = item.name || `${item.lat.toFixed(4)}, ${item.lon.toFixed(4)}`;
        const tr = document.createElement('tr');
        tr.classList.add('clickable-row');
        tr.onclick = () => focusMapOn(item.lat, item.lon);
        tr.title = "Click to view on map";
        
        tr.innerHTML = `
            <td>${idx + 1}</td>
            <td><strong>${name}</strong></td>
            <td style="color:var(--accent-red); font-weight:bold;">${item.collisions}</td>
        `;
        tableBody.appendChild(tr);
    });
}

function focusMapOn(lat, lon) {
    if (map) {
        map.flyTo([lat, lon], 16, { animate: true, duration: 1.5 });
        
        // Add a temporary ping marker to highlight the spot
        const ping = L.circleMarker([lat, lon], {
            radius: 30,
            color: '#ef4444',
            fillColor: '#ef4444',
            fillOpacity: 0.4,
            weight: 2
        }).addTo(map);
        
        // Remove ping after 3 seconds
        setTimeout(() => {
            if (map.hasLayer(ping)) {
                map.removeLayer(ping);
            }
        }, 3000);
    }
}

// 7b. Risk Demarcation Summary
function updateRiskSummary(locationRanked) {
    const summaryDiv = document.getElementById('risk-summary');
    const critical = locationRanked.filter(l => l.risk >= 20);
    const high = locationRanked.filter(l => l.risk >= 10 && l.risk < 20);
    const moderate = locationRanked.filter(l => l.risk >= 5 && l.risk < 10);
    
    summaryDiv.innerHTML = `
        <div class="risk-zone critical">
            <span class="risk-badge critical">CRITICAL</span>
            <span>${critical.length} locations — ${critical.reduce((s,l)=>s+l.doa,0)} DOA, ${critical.reduce((s,l)=>s+l.calls,0)} total calls</span>
        </div>
        <div class="risk-zone high">
            <span class="risk-badge high">HIGH</span>
            <span>${high.length} locations — ${high.reduce((s,l)=>s+l.doa,0)} DOA, ${high.reduce((s,l)=>s+l.calls,0)} total calls</span>
        </div>
        <div class="risk-zone moderate">
            <span class="risk-badge moderate">MODERATE</span>
            <span>${moderate.length} locations — ${moderate.reduce((s,l)=>s+l.doa,0)} DOA, ${moderate.reduce((s,l)=>s+l.calls,0)} total calls</span>
        </div>
    `;
}

// 8. Static Chart Initialization (On load, using pre-calculated metadata)
function initStaticCharts(meta) {
    const ctxTrend = document.getElementById('monthly-trend-chart').getContext('2d');
    
    const months = meta.monthly_trends.map(t => t.month);
    const trendCounts = meta.monthly_trends.map(t => t.count);
    
    trendChartInstance = new Chart(ctxTrend, {
        type: 'line',
        data: {
            labels: months,
            datasets: [{
                label: 'Emergency Calls',
                data: trendCounts,
                borderColor: '#2563eb',
                backgroundColor: 'rgba(37, 99, 235, 0.1)',
                tension: 0.3,
                fill: true,
                borderWidth: 2.5
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: {
                y: { grid: { color: '#e2e8f0' } },
                x: { grid: { display: false } }
            }
        }
    });
}

// 9. Interactive Chart Re-drawing based on filters
function updateInteractiveCharts(data) {
    // A. Triage Breakdown Chart
    const ctxTriage = document.getElementById('triage-breakdown-chart').getContext('2d');
    
    const triageCounts = {'RED': 0, 'YELLOW': 0, 'GREEN': 0, 'OTHERS': 0, 'UNKNOWN': 0};
    data.forEach(row => {
        triageCounts[row.Clean_Triage] = (triageCounts[row.Clean_Triage] || 0) + 1;
    });
    
    if (triageChartInstance) triageChartInstance.destroy();
    
    triageChartInstance = new Chart(ctxTriage, {
        type: 'doughnut',
        data: {
            labels: Object.keys(triageCounts),
            datasets: [{
                data: Object.values(triageCounts),
                backgroundColor: ['#ef4444', '#f59e0b', '#10b981', '#6b7280', '#cbd5e1']
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { position: 'right', labels: { boxWidth: 12, font: { family: 'Inter' } } }
            },
            cutout: '60%'
        }
    });
    
    // B. DOA by Event Location — Top 15
    const doaByLoc = {};
    data.filter(row => row.Clean_Outcome.includes('WHITE TAG')).forEach(row => {
        const loc = row['Event Location'] ? row['Event Location'].trim().toUpperCase() : 'UNKNOWN';
        doaByLoc[loc] = (doaByLoc[loc] || 0) + 1;
    });
    const sortedDoaLoc = Object.entries(doaByLoc).sort((a, b) => b[1] - a[1]).slice(0, 15);
    
    const ctxDoaLoc = document.getElementById('doa-location-chart').getContext('2d');
    if (doaLocationChartInstance) doaLocationChartInstance.destroy();
    
    doaLocationChartInstance = new Chart(ctxDoaLoc, {
        type: 'bar',
        data: {
            labels: sortedDoaLoc.map(d => d[0].length > 25 ? d[0].substring(0, 25) + '...' : d[0]),
            datasets: [{
                data: sortedDoaLoc.map(d => d[1]),
                backgroundColor: 'rgba(239, 68, 68, 0.8)',
                borderColor: '#dc2626',
                borderWidth: 1
            }]
        },
        options: {
            indexAxis: 'y',
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: {
                x: { grid: { color: '#e2e8f0' }, title: { display: true, text: 'DOA Count' } },
                y: { grid: { display: false }, ticks: { font: { size: 10 } } }
            }
        }
    });
    
    // C. District KPI & DOA Charts
    const validRt = data.filter(row => row.Clean_Response_Time >= 0 && row.Clean_Response_Time <= 180);
    
    // Group KPI by district
    const districtKpis = {};
    const districtTotals = {};
    validRt.forEach(row => {
        const d = row.Clean_District;
        districtTotals[d] = (districtTotals[d] || 0) + 1;
        if (row.KPI_Met) {
            districtKpis[d] = (districtKpis[d] || 0) + 1;
        }
    });
    
    const kpiRates = [];
    const districtsList = Object.keys(districtTotals).sort();
    
    districtsList.forEach(d => {
        const total = districtTotals[d];
        const met = districtKpis[d] || 0;
        const rate = (met / total) * 100;
        kpiRates.push({district: d, rate: rate});
    });
    
    // Sort KPI descending
    kpiRates.sort((a, b) => b.rate - a.rate);
    
    const ctxKpi = document.getElementById('district-kpi-chart').getContext('2d');
    if (kpiChartInstance) kpiChartInstance.destroy();
    
    kpiChartInstance = new Chart(ctxKpi, {
        type: 'bar',
        data: {
            labels: kpiRates.map(r => r.district.split('-')[1] || r.district),
            datasets: [{
                data: kpiRates.map(r => r.rate),
                backgroundColor: 'rgba(22, 163, 74, 0.75)',
                borderColor: '#16a34a',
                borderWidth: 1
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: {
                y: { min: 0, max: 100, ticks: { callback: v => `${v}%` } }
            }
        }
    });
    
    // D. DOA Cases count by District
    const doaCases = data.filter(row => row.Clean_Outcome.includes('WHITE TAG'));
    const doaCounts = {};
    doaCases.forEach(row => {
        const d = row.Clean_District;
        doaCounts[d] = (doaCounts[d] || 0) + 1;
    });
    
    const sortedDoa = Object.entries(doaCounts)
        .sort((a, b) => b[1] - a[1]);
        
    const ctxDoa = document.getElementById('district-doa-chart').getContext('2d');
    if (doaChartInstance) doaChartInstance.destroy();
    
    doaChartInstance = new Chart(ctxDoa, {
        type: 'bar',
        data: {
            labels: sortedDoa.map(d => d[0].split('-')[1] || d[0]),
            datasets: [{
                data: sortedDoa.map(d => d[1]),
                backgroundColor: 'rgba(71, 85, 105, 0.75)',
                borderColor: '#475569',
                borderWidth: 1
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: {
                y: { grid: { color: '#e2e8f0' } }
            }
        }
    });
}

// 10. Descriptive Statistics
function updateDescriptiveStats(data) {
    const total = data.length || 1;
    
    // Helper to generate table HTML
    const genTable = (counts) => {
        let html = '';
        Object.entries(counts).sort((a,b)=>b[1]-a[1]).forEach(([key, count]) => {
            if (!key || key === 'UNKNOWN') return;
            const pct = ((count / total) * 100).toFixed(1);
            html += `<tr><td>${key}</td><td>${count} <span class="pct">(${pct}%)</span></td></tr>`;
        });
        return html;
    };

    // Case Category
    const caseCat = {};
    data.forEach(r => { let c = r['Case Category'] ? r['Case Category'].toUpperCase() : 'UNKNOWN'; caseCat[c] = (caseCat[c] || 0) + 1; });
    document.getElementById('desc-case-cat').innerHTML = genTable(caseCat);

    // Patient Category
    const patCat = {};
    data.forEach(r => { let c = r['Patient Category'] ? r['Patient Category'].toUpperCase() : 'UNKNOWN'; patCat[c] = (patCat[c] || 0) + 1; });
    document.getElementById('desc-patient-cat').innerHTML = genTable(patCat);

    // Triage
    const triage = {};
    data.forEach(r => { let c = r.Clean_Triage; triage[c] = (triage[c] || 0) + 1; });
    document.getElementById('desc-triage').innerHTML = genTable(triage);

    // Outcome
    const outcome = {};
    data.forEach(r => { let c = r.Clean_Outcome; outcome[c] = (outcome[c] || 0) + 1; });
    document.getElementById('desc-outcome').innerHTML = genTable(outcome);
}

// 11. Cross-Tabulation
function updateCrosstab(data, type) {
    const table = document.getElementById('crosstab-table');
    table.innerHTML = '';
    if (data.length === 0) return;

    let colField, rowField;
    if (type === 'triage_district') { rowField = 'Clean_District'; colField = 'Clean_Triage'; }
    else if (type === 'triage_outcome') { rowField = 'Clean_Outcome'; colField = 'Clean_Triage'; }
    else if (type === 'triage_category') { rowField = 'Case Category'; colField = 'Clean_Triage'; }
    else if (type === 'district_outcome') { rowField = 'Clean_District'; colField = 'Clean_Outcome'; }
    
    const rows = new Set();
    const cols = new Set();
    const matrix = {};

    data.forEach(r => {
        let rv = r[rowField] ? r[rowField].toUpperCase() : 'UNKNOWN';
        let cv = r[colField] ? r[colField].toUpperCase() : 'UNKNOWN';
        if (rv === 'UNKNOWN' || cv === 'UNKNOWN') return;
        
        rows.add(rv);
        cols.add(cv);
        if (!matrix[rv]) matrix[rv] = {};
        matrix[rv][cv] = (matrix[rv][cv] || 0) + 1;
    });

    const colArr = Array.from(cols).sort();
    const rowArr = Array.from(rows).sort();

    // Header
    let thead = '<tr><th>' + rowField.replace('Clean_', '') + ' \\ ' + colField.replace('Clean_', '') + '</th>';
    colArr.forEach(c => thead += `<th>${c}</th>`);
    thead += '<th>TOTAL</th></tr>';

    // Body
    let tbody = '';
    rowArr.forEach(r => {
        let tr = `<tr><td>${r}</td>`;
        let total = 0;
        colArr.forEach(c => {
            const val = matrix[r][c] || 0;
            total += val;
            tr += `<td>${val}</td>`;
        });
        tr += `<td><strong>${total}</strong></td></tr>`;
        tbody += tr;
    });
    
    table.innerHTML = thead + tbody;
}

// 12. Analysis Interactive Chart
function updateAnalysisChart(data, type) {
    const ctx = document.getElementById('analysis-chart').getContext('2d');
    if (analysisChartInstance) analysisChartInstance.destroy();
    if (data.length === 0) return;

    let config = { type: 'bar', data: { labels: [], datasets: [] }, options: { responsive: true, maintainAspectRatio: false } };

    if (type === 'epi_week') {
        const counts = {};
        data.forEach(r => {
            if (r['Call Created_dt']) {
                const d = new Date(r['Call Created_dt']);
                if (!isNaN(d)) {
                    // Calculate ISO Week Number
                    const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
                    date.setUTCDate(date.getUTCDate() + 4 - (date.getUTCDay() || 7));
                    const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
                    const weekNo = Math.ceil((((date - yearStart) / 86400000) + 1) / 7);
                    
                    const label = `Week ${weekNo.toString().padStart(2, '0')}`;
                    counts[label] = (counts[label] || 0) + 1;
                }
            }
        });
        const labels = Object.keys(counts).sort();
        const dataset = labels.map(l => counts[l]);
        
        config.type = 'line';
        config.data.labels = labels;
        config.data.datasets = [{ 
            label: 'Total Calls', 
            data: dataset, 
            borderColor: '#f59e0b', 
            backgroundColor: '#f59e0b',
            tension: 0.3,
            fill: false,
            pointRadius: 4
        }];
    } else if (type === 'hour') {
        const counts = new Array(24).fill(0);
        data.forEach(r => {
            if (r['Call Created_dt']) {
                const date = new Date(r['Call Created_dt']);
                if (!isNaN(date)) counts[date.getHours()]++;
            }
        });
        config.data.labels = Array.from({length: 24}, (_, i) => `${i}:00`);
        config.data.datasets = [{ label: 'Calls', data: counts, backgroundColor: '#3b82f6' }];
    } else if (type === 'dow') {
        const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const counts = new Array(7).fill(0);
        data.forEach(r => {
            if (r['Call Created_dt']) {
                const date = new Date(r['Call Created_dt']);
                if (!isNaN(date)) counts[date.getDay()]++;
            }
        });
        config.data.labels = days;
        config.data.datasets = [{ label: 'Calls', data: counts, backgroundColor: '#8b5cf6' }];
    } else if (type === 'rt_hist') {
        const bins = {'0-5m': 0, '5-10m': 0, '10-15m': 0, '15-20m': 0, '20-30m': 0, '30-60m': 0, '60m+': 0};
        data.forEach(r => {
            const rt = r.Clean_Response_Time;
            if (isNaN(rt) || rt < 0) return;
            if (rt <= 5) bins['0-5m']++;
            else if (rt <= 10) bins['5-10m']++;
            else if (rt <= 15) bins['10-15m']++;
            else if (rt <= 20) bins['15-20m']++;
            else if (rt <= 30) bins['20-30m']++;
            else if (rt <= 60) bins['30-60m']++;
            else bins['60m+']++;
        });
        config.data.labels = Object.keys(bins);
        config.data.datasets = [{ label: 'Calls', data: Object.values(bins), backgroundColor: '#ef4444' }];
    } else if (type === 'triage_month') {
        const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        const series = { 'RED': Array(12).fill(0), 'YELLOW': Array(12).fill(0), 'GREEN': Array(12).fill(0), 'OTHERS': Array(12).fill(0) };
        data.forEach(r => {
            const m = months.indexOf(r.Month_Name);
            if (m !== -1 && series[r.Clean_Triage]) series[r.Clean_Triage][m]++;
        });
        config.data.labels = months;
        config.data.datasets = [
            { label: 'RED', data: series['RED'], backgroundColor: '#ef4444' },
            { label: 'YELLOW', data: series['YELLOW'], backgroundColor: '#f59e0b' },
            { label: 'GREEN', data: series['GREEN'], backgroundColor: '#10b981' },
            { label: 'OTHERS', data: series['OTHERS'], backgroundColor: '#6b7280' }
        ];
        config.options.scales = { x: { stacked: true }, y: { stacked: true } };
    } else if (type === 'cat_district') {
        const districts = [...new Set(data.map(d => d.Clean_District))].filter(d => d !== 'UNKNOWN').sort();
        const cats = [...new Set(data.map(d => d['Case Category'] ? d['Case Category'].toUpperCase() : 'UNKNOWN'))].filter(d => d !== 'UNKNOWN');
        
        const matrix = {};
        data.forEach(r => {
            const d = r.Clean_District;
            const c = r['Case Category'] ? r['Case Category'].toUpperCase() : 'UNKNOWN';
            if (d !== 'UNKNOWN' && c !== 'UNKNOWN') {
                if (!matrix[c]) matrix[c] = {};
                matrix[c][d] = (matrix[c][d] || 0) + 1;
            }
        });

        config.data.labels = districts;
        config.data.datasets = cats.map((c, i) => ({
            label: c,
            data: districts.map(d => matrix[c]?.[d] || 0),
            backgroundColor: ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6'][i % 5]
        }));
    }

    analysisChartInstance = new Chart(ctx, config);
}

// 13. Dynamic Spatial Layers (Junctions & Hotspots)
function updateDynamicSpatialLayers(data) {
    if (!baseJunctions || !baseHotspots) return;
    
    // Quick filter valid coords from data to speed up loop
    const validData = data.filter(r => r.Latitude && r.Longitude).map(r => ({
        lat: parseFloat(r.Latitude),
        lon: parseFloat(r.Longitude)
    }));

    // 1. Calculate Dynamic Junctions (100m buffer ~ 0.0009 degrees)
    junctionsData = baseJunctions.map(j => {
        let collisions = 0;
        for (let i = 0; i < validData.length; i++) {
            const dLat = validData[i].lat - j.lat;
            const dLon = validData[i].lon - j.lon;
            if (Math.sqrt(dLat*dLat + dLon*dLon) < 0.0009) collisions++;
        }
        return { ...j, collisions };
    }).filter(j => j.collisions > 0).sort((a,b) => b.collisions - a.collisions);
    
    if (junctionsLayer) {
        junctionsLayer.clearLayers();
        junctionsData.forEach(j => {
            const radius = Math.min(Math.max(j.collisions * 0.4, 5), 25);
            const marker = L.circleMarker([j.lat, j.lon], {
                radius: radius, fillColor: '#ef4444', color: '#ffffff', weight: 1.5, opacity: 0.9, fillOpacity: 0.75
            }).bindPopup(`
                <div style="font-family:'Inter',sans-serif;font-size:12px;">
                    <strong>Junction:</strong> ${j.name || (j.lat.toFixed(4) + ', ' + j.lon.toFixed(4))}<br>
                    <strong>Collision Count (100m Buffer):</strong> <span class="leaflet-popup-content-value">${j.collisions}</span>
                </div>
            `);
            junctionsLayer.addLayer(marker);
        });
    }

    // 2. Calculate Dynamic Hotspots
    // We use the pre-computed Gi* centroid locations as anchors, 
    // and dynamically re-count their cluster volume using the current filter.
    hotspotsData = baseHotspots.map(h => {
        let count = 0;
        for (let i = 0; i < validData.length; i++) {
            const dLat = validData[i].lat - h.lat;
            const dLon = validData[i].lon - h.lon;
            if (Math.sqrt(dLat*dLat + dLon*dLon) < 0.0009) count++;
        }
        
        // Recalculate pseudo Z-score relative to filter density
        const expected = (h.count / Math.max(1, (rawData ? rawData.length : 1))) * data.length;
        const zscore = expected > 0 ? (count - expected) / Math.sqrt(expected) : 0;
        
        return { ...h, count, zscore: Math.max(0, zscore) };
    }).filter(h => h.count > 0).sort((a,b) => b.count - a.count);
    
    if (hotspotsLayer) {
        hotspotsLayer.clearLayers();
        hotspotsData.forEach(h => {
            const marker = L.circleMarker([h.lat, h.lon], {
                radius: 8, fillColor: '#9333ea', color: '#ffffff', weight: 2, opacity: 0.95, fillOpacity: 0.8
            }).bindPopup(`
                <div style="font-family:'Inter',sans-serif;font-size:12px;">
                    <strong>Dynamic Hotspot Cluster</strong><br>
                    <strong>Collision Count:</strong> ${h.count}<br>
                    <strong>Base Z-Score:</strong> ${h.zscore.toFixed(2)}
                </div>
            `);
            hotspotsLayer.addLayer(marker);
        });
    }
}
