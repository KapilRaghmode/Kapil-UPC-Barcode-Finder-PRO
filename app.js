(function () {
  'use strict';

  // Keep the existing storage keys so saved items and sync settings survive the UI redesign.
  const STORAGE_KEY = 'upc_finder_custom_items_v1';
  const HISTORY_KEY = 'upc_finder_lookup_history_v1';
  const CACHE_KEY = 'upc_finder_api_cache_v1';
  const IMAGE_OVERRIDES_KEY = 'upc_finder_product_images_v1';
  const SYNC_URL_KEY = 'upc_finder_sync_url';
  const CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
  const MAX_HISTORY = 40;
  const MAX_CACHE_ENTRIES = 100;
  const TABLE_LIMIT = 60;
  const MAX_INLINE_IMAGE_CHARS = 500_000;
  const $ = id => document.getElementById(id);
  const toast = $('toast');
  const searchInput = $('search-input');
  const suggestionBox = $('suggestions');
  const searchStatus = $('search-status');
  const resultCard = $('result-card');
  const image = $('product-image');
  const photoPlaceholder = $('photo-placeholder');
  const searchModeButtons = [...document.querySelectorAll('.mode-toggle button')];
  const rawCatalog = JSON.parse($('upc-data').textContent);

  // Centralized user feedback keeps storage and network failures visible instead of silent.
  function showToast(message) {
    toast.textContent = message;
    toast.classList.add('show');
    window.clearTimeout(showToast.timer);
    showToast.timer = window.setTimeout(() => toast.classList.remove('show'), 2600);
  }

  // Rate-limit each catalog independently; one catalog's traffic does not delay the others.
  async function fetchOpenFactsJson(url) {
    const origin = new URL(url).origin;
    const previousRequestAt = lastOpenFactsRequestAt.get(origin) || 0;
    const wait = Math.max(0, 4200 - (Date.now() - previousRequestAt));
    if (wait) await new Promise(resolve => window.setTimeout(resolve, wait));
    lastOpenFactsRequestAt.set(origin, Date.now());
    return fetchJson(url, 4500);
  }

  // Storage may be disabled or full; fallbacks preserve local browsing while writes report failure.
  function setSearchStatus(message, state) {
    searchStatus.textContent = message;
    searchStatus.dataset.state = state || '';
  }

  function readStorage(key, fallback) {
    try {
      const value = localStorage.getItem(key);
      return value ? JSON.parse(value) : fallback;
    } catch (error) {
      showToast('Browser storage could not be read. Check storage permissions.');
      return fallback;
    }
  }

  function writeStorage(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (error) {
      showToast('Could not save to browser storage. Export a backup or free storage space.');
      return false;
    }
  }

  // Catalog and API text is untrusted: escape HTML and allow only web image URLs before rendering.
  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, char => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
  }

  function safeImageUrl(value) {
    if (!value) return '';
    try {
      const url = new URL(String(value), window.location.href);
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
    } catch (error) {
      return '';
    }
  }

  // Uploaded photos use compressed raster data only; SVG data URLs are never accepted.
  function safeProductImage(value) {
    const text = String(value || '').trim();
    if (/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(text)) {
      return text.length <= MAX_INLINE_IMAGE_CHARS ? text : '';
    }
    return safeImageUrl(text);
  }

  // Resize uploads before storage so browser quota remains available for products and history.
  async function compressImageFile(file) {
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowedTypes.includes(file.type)) {
      throw new Error('Choose a JPEG, PNG, or WebP product photo.');
    }
    if (file.size > 10 * 1024 * 1024) {
      throw new Error('Photo must be smaller than 10 MB.');
    }

    const sourceUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('The selected photo could not be read.'));
      reader.readAsDataURL(file);
    });
    const sourceImage = await new Promise((resolve, reject) => {
      const photo = new Image();
      photo.onload = () => resolve(photo);
      photo.onerror = () => reject(new Error('The selected file is not a readable image.'));
      photo.src = sourceUrl;
    });

    const maxDimension = 640;
    const scale = Math.min(1, maxDimension / Math.max(sourceImage.naturalWidth, sourceImage.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(sourceImage.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(sourceImage.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Photo compression is not supported in this browser.');

    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(sourceImage, 0, 0, canvas.width, canvas.height);
    let compressed = canvas.toDataURL('image/jpeg', 0.78);
    if (compressed.length > MAX_INLINE_IMAGE_CHARS) {
      compressed = canvas.toDataURL('image/jpeg', 0.58);
    }
    if (compressed.length > MAX_INLINE_IMAGE_CHARS) {
      throw new Error('This photo is still too large after compression. Choose a smaller image.');
    }
    return compressed;
  }

  function normalizeProduct(row, source) {
    if (Array.isArray(row)) {
      row = { code: row[0], upc: row[1], name: row[2], uom: row[3], mrp: row[4] };
    }
    if (!row || typeof row !== 'object') return null;
    const upc = String(row.upc || row.barcode || row.code_value || '').trim();
    const name = String(row.name || row.product_name || row.title || '').trim();
    if (!/^\d+$/.test(upc) || !name) return null;
    const rawCode = row.itemCode || row.item_code || row.itemcode || row.code || '';
    const rawImages = [
      row.image,
      ...(Array.isArray(row.imageCandidates) ? row.imageCandidates : []),
      row.image_front_small_url,
      row.image_front_url,
      row.image_url
    ];
    const imageCandidates = [...new Set(rawImages.map(safeProductImage).filter(Boolean))];
    const image = imageCandidates[0] || '';
    return {
      code: String(rawCode).trim(),
      upc,
      name,
      uom: String(row.uom || row.quantity || '').trim(),
      mrp: row.mrp === '' || row.mrp == null ? (row.price == null ? null : row.price) : row.mrp,
      image,
      imageCandidates,
      baseImage: image,
      source: source || row.source || 'local',
      custom: Boolean(row.custom),
      shared: Boolean(row.shared)
    };
  }

  function loadProductList(key) {
    const list = readStorage(key, []);
    return Array.isArray(list)
      ? list.map(row => normalizeProduct(row, row && row.source ? row.source : 'local')).filter(Boolean)
      : [];
  }

  function applySavedImageOverride(product) {
    const savedImage = safeProductImage(imageOverrides[product.upc]);
    if (savedImage) {
      product.image = savedImage;
      product.userImageOverride = true;
    }
    return product;
  }

  // Local custom products, history, and API responses persist independently in this browser.
  let customList = loadProductList(STORAGE_KEY);
  let history = loadProductList(HISTORY_KEY);
  let apiCache = readStorage(CACHE_KEY, {});
  if (!apiCache || typeof apiCache !== 'object' || Array.isArray(apiCache)) apiCache = {};
  let imageOverrides = readStorage(IMAGE_OVERRIDES_KEY, {});
  if (!imageOverrides || typeof imageOverrides !== 'object' || Array.isArray(imageOverrides)) imageOverrides = {};
  let sharedItems = [];
  let syncUrl = '';
  try {
    syncUrl = localStorage.getItem(SYNC_URL_KEY) || '';
  } catch (error) {
    showToast('Shared sync settings could not be read from browser storage.');
  }

  const products = [];
  const byCode = new Map();
  const byUpc = new Map();
  let currentSuggestions = [];
  let currentVariants = [];
  let currentVariantIndex = 0;
  let currentMode = 'auto';
  let highlightedSuggestion = -1;
  let scannerRunning = false;
  let scanSession = 0;
  let activeScanCallback = null;
  let activeLookup = false;
  const lastOpenFactsRequestAt = new Map();
  const failedProductImageUpcs = new Set();
  const explicitPhotoLookupUpcs = new Set();
  let soundOn = false;
  let uploadedProductImage = '';
  let originalProductImage = '';
  let formImageUploadSequence = 0;
  let imageRenderSequence = 0;

  // Rebuild both indexes together after every local/shared data change to keep search consistent.
  function rebuildIndex() {
    const sharedKeys = new Set(sharedItems.map(item => `${item.code}|${item.upc}`));
    const localItems = customList.filter(item => !sharedKeys.has(`${item.code}|${item.upc}`));
    products.length = 0;
    for (const row of rawCatalog) {
      const product = normalizeProduct({
        code: row[0], upc: row[1], name: row[2], uom: row[3], mrp: row[4]
      }, 'Built-in');
      if (product) products.push(applySavedImageOverride(product));
    }
    for (const item of sharedItems) {
      const product = normalizeProduct(item, 'Shared');
      if (product) {
        product.shared = true;
        products.push(applySavedImageOverride(product));
      }
    }
    for (const item of localItems) {
      const product = normalizeProduct(item, 'Your product');
      if (product) {
        product.custom = true;
        products.push(applySavedImageOverride(product));
      }
    }
    byCode.clear();
    byUpc.clear();
    for (const product of products) {
      if (product.code) {
        if (!byCode.has(product.code)) byCode.set(product.code, []);
        byCode.get(product.code).push(product);
      }
      if (!byUpc.has(product.upc)) byUpc.set(product.upc, product);
    }
    $('total-count').textContent = products.length.toLocaleString('en-IN');
    $('database-count').textContent = `${customList.length.toLocaleString('en-IN')} saved locally`;
    renderDatabase();
  }

  function formatPrice(value) {
    if (value === '' || value == null) return '—';
    const amount = Number(value);
    return Number.isFinite(amount) ? `₹${amount.toLocaleString('en-IN')}` : String(value);
  }

  function badgeFor(product) {
    if (product.shared) return '<span class="custom-badge shared">SHARED</span>';
    if (product.custom) return '<span class="custom-badge">YOURS</span>';
    return '';
  }

  // Typing searches local data only; external requests are reserved for explicit Search/Enter.
  function searchLocal(query) {
    const q = query.trim().toLocaleLowerCase();
    if (!q) return [];
    if (currentMode === 'code' && !/^\d+$/.test(q)) return [];
    if (currentMode !== 'name' && /^\d+$/.test(q)) {
      const exactUpc = byUpc.get(q);
      if (exactUpc && currentMode !== 'code') return [exactUpc];
      const exactCode = byCode.get(q);
      if (exactCode) return exactCode.slice(0, 60);
      const matches = [];
      for (const product of products) {
        if (product.code.startsWith(q) || (currentMode !== 'code' && product.upc.startsWith(q))) {
          matches.push(product);
          if (matches.length >= 60) break;
        }
      }
      return matches;
    }
    const starts = [];
    const contains = [];
    for (const product of products) {
      const name = product.name.toLocaleLowerCase();
      if (name.startsWith(q)) starts.push(product);
      else if (name.includes(q)) contains.push(product);
      if (starts.length >= 60) break;
    }
    return starts.concat(contains).slice(0, 60);
  }

  function renderSuggestions(matches) {
    currentSuggestions = matches;
    highlightedSuggestion = -1;
    if (!matches.length) {
      suggestionBox.innerHTML = '';
      suggestionBox.classList.remove('show');
      $('browse-list').style.display = 'none';
      return;
    }
    suggestionBox.innerHTML = matches.slice(0, 8).map((product, index) => `
      <button class="sugg-item" type="button" data-index="${index}">
        <span class="sugg-name">${escapeHtml(product.name)}${badgeFor(product)}<span class="code">#${escapeHtml(product.code || '—')} · UPC ${escapeHtml(product.upc)}</span></span>
        <span class="sugg-price">${escapeHtml(formatPrice(product.mrp))}</span>
      </button>
    `).join('') + (matches.length > 8 ? `<div class="sugg-more">${matches.length - 8} more results — refine your search</div>` : '');
    suggestionBox.classList.add('show');
    suggestionBox.querySelectorAll('.sugg-item').forEach(button => {
      button.addEventListener('click', () => selectProduct(matches[Number(button.dataset.index)], true));
    });
    renderBrowseList(matches);
  }

  function renderBrowseList(matches) {
    const list = $('browse-list');
    if (matches.length < 2) {
      list.style.display = 'none';
      return;
    }
    list.style.display = 'block';
    $('browse-count-label').textContent = `${matches.length}${matches.length >= 60 ? '+' : ''} matches`;
    $('browse-rows').innerHTML = matches.slice(0, 60).map((product, index) => `
      <button class="browse-row" type="button" data-index="${index}">
        <span><span class="n">${escapeHtml(product.name)}${badgeFor(product)}</span><span class="c">#${escapeHtml(product.code || '—')} · UPC ${escapeHtml(product.upc)}</span></span>
        <span class="p">${escapeHtml(formatPrice(product.mrp))}</span>
      </button>
    `).join('');
    $('browse-rows').querySelectorAll('.browse-row').forEach(button => {
      button.addEventListener('click', () => selectProduct(matches[Number(button.dataset.index)], true));
    });
  }

  function addToHistory(product) {
    const entry = normalizeProduct(product, product.source);
    if (!entry) return;
    if (entry.image.startsWith('data:image/')) entry.image = '';
    history = [entry, ...history.filter(item => item.upc !== entry.upc)].slice(0, MAX_HISTORY);
    if (writeStorage(HISTORY_KEY, history)) renderHistory();
  }

  function selectProduct(product, enrichPhoto = false) {
    if (!product) return;
    suggestionBox.classList.remove('show');
    currentVariants = product.code && byCode.has(product.code) && !product.source?.startsWith('Open') && product.source !== 'UPCitemdb'
      ? byCode.get(product.code)
      : [product];
    currentVariantIndex = Math.max(0, currentVariants.findIndex(item => item.upc === product.upc));
    renderVariant();
    resultCard.classList.add('show');
    $('empty-state').style.display = 'none';
    $('scan-line').classList.remove('animate');
    void $('scan-line').offsetWidth;
    $('scan-line').classList.add('animate');
    playBeep();
    addToHistory(product);
    setSearchStatus(`Showing ${product.source || 'local catalog'} result.`, 'success');
    if (enrichPhoto) {
      explicitPhotoLookupUpcs.add(product.upc);
      enrichLocalImage(product);
    }
  }

  // Use UPC/EAN only with a valid check digit; CODE128 accepts other digit-only item barcodes.
  function hasValidCheckDigit(code) {
    const digits = [...code].map(Number);
    const check = digits.pop();
    const sum = digits.reduce((total, digit, index) => total + digit * ((digits.length - index) % 2 ? 3 : 1), 0);
    return (10 - (sum % 10)) % 10 === check;
  }

  function barcodeFormat(code) {
    if (code.length === 12 && hasValidCheckDigit(code)) return 'UPC';
    if (code.length === 13 && hasValidCheckDigit(code)) return 'EAN13';
    return 'CODE128';
  }

  function renderVariant() {
    const product = currentVariants[currentVariantIndex];
    if (!product) return;
    $('res-name').innerHTML = `${escapeHtml(product.name)}${badgeFor(product)}`;
    $('res-price').textContent = formatPrice(product.mrp);
    $('res-code').textContent = product.code || '—';
    $('res-uom').textContent = product.uom || '—';
    $('res-source').textContent = product.source || 'Local';
    $('upc-text').textContent = product.upc;
    const format = barcodeFormat(product.upc);
    $('barcode-format').textContent = format === 'CODE128' ? 'CODE128 · fallback format' : format;
    try {
      if (typeof JsBarcode !== 'function') throw new Error('Barcode renderer is unavailable.');
      JsBarcode('#barcode-svg', product.upc, {
        format, width: 2, height: 66, displayValue: false,
        background: '#f5f4f0', lineColor: '#14181f', margin: 8
      });
    } catch (error) {
      $('barcode-svg').innerHTML = '';
      setSearchStatus('Barcode drawing is unavailable. Product details are still shown.', 'warning');
    }
    image.hidden = true;
    image.removeAttribute('src');
    photoPlaceholder.hidden = false;
    const renderSequence = ++imageRenderSequence;
    const catalogProduct = products.find(item => item.upc === product.upc && item.image);
    const candidates = [...new Set([
      safeProductImage(imageOverrides[product.upc]),
      ...(catalogProduct?.imageCandidates || []),
      ...(product.imageCandidates || []),
      safeProductImage(product.image)
    ].filter(Boolean))];
    let imageIndex = 0;
    const tryNextImage = () => {
      if (renderSequence !== imageRenderSequence) return;
      const nextImage = candidates[imageIndex++];
      if (!nextImage) {
        image.hidden = true;
        photoPlaceholder.hidden = false;
        $('find-product-photo-btn').hidden = false;
        if (!imageOverrides[product.upc]) {
          failedProductImageUpcs.add(product.upc);
          if (explicitPhotoLookupUpcs.delete(product.upc)) enrichLocalImage(product);
        }
        return;
      }
      image.onload = () => {
        if (renderSequence !== imageRenderSequence) return;
        failedProductImageUpcs.delete(product.upc);
        image.hidden = false;
        photoPlaceholder.hidden = true;
      };
      image.onerror = tryNextImage;
      image.src = nextImage;
    };
    if (candidates.length) {
      tryNextImage();
    }
    $('find-product-photo-btn').hidden = candidates.length > 0 && !failedProductImageUpcs.has(product.upc);
    $('remove-product-photo-btn').hidden = !imageOverrides[product.upc];
    $('photo-message').textContent = '';
    const variants = $('variant-row');
    if (currentVariants.length > 1) {
      variants.innerHTML = currentVariants.map((item, index) => `
        <button class="variant-chip ${index === currentVariantIndex ? 'active' : ''}" type="button" data-index="${index}">
          UPC ${escapeHtml(item.upc)}${item.mrp ? ` · ${escapeHtml(formatPrice(item.mrp))}` : ''}
        </button>
      `).join('');
      variants.querySelectorAll('.variant-chip').forEach(button => {
        button.addEventListener('click', () => {
          currentVariantIndex = Number(button.dataset.index);
          renderVariant();
        });
      });
    } else {
      variants.innerHTML = '';
    }
  }

  function runLocalSearch() {
    const query = searchInput.value.trim();
    $('empty-state').style.display = query ? 'none' : 'block';
    if (!query) {
      resultCard.classList.remove('show');
      $('browse-list').style.display = 'none';
      renderSuggestions([]);
      setSearchStatus('Searches start with your built-in and saved catalog.');
      return [];
    }
    const matches = searchLocal(query);
    resultCard.classList.remove('show');
    const exact = /^\d+$/.test(query) && currentMode !== 'name'
      ? (currentMode === 'code' ? (byCode.get(query) || [])[0] : byUpc.get(query) || (byCode.get(query) || [])[0])
      : null;
    if (exact) {
      renderSuggestions([]);
      selectProduct(exact);
      return [exact];
    }
    renderSuggestions(matches);
    if (matches.length) {
      setSearchStatus(`${matches.length}${matches.length === 60 ? '+' : ''} local match${matches.length === 1 ? '' : 'es'} found.`, 'success');
    } else {
      setSearchStatus('No local match. Select Search to check open product databases.');
    }
    return matches;
  }

  // Normalize distinct open-catalog response shapes into the same product model used locally.
  function productFromOpenFacts(product, source) {
    if (!product || !product.code) return null;
    const imageCandidates = [
      product.image_front_url,
      product.image_url,
      product.image_front_small_url
    ].filter(Boolean);
    const name = product.product_name || product.product_name_en || product.generic_name || product.brands || 'Unnamed product';
    return normalizeProduct({
      code: '',
      upc: product.code,
      name,
      uom: product.quantity || '',
      imageCandidates
    }, source);
  }

  function productFromUpcItemDb(product) {
    if (!product) return null;
    return normalizeProduct({
      code: '',
      upc: product.upc || product.ean || '',
      name: product.title || product.description || '',
      uom: product.size || '',
      mrp: product.currency === 'INR' ? product.lowest_recorded_price : null,
      imageCandidates: Array.isArray(product.images) ? product.images : []
    }, 'UPCitemdb');
  }

  // Bound every API request so an unavailable free service cannot stall the search experience.
  async function fetchJson(url, timeoutMs) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`Request failed (${response.status}).`);
      return await response.json();
    } finally {
      window.clearTimeout(timeout);
    }
  }

  // Prefer one result per barcode, with a normalized-name fallback for records without a code.
  function dedupeProducts(list) {
    const results = [];
    const byIdentity = new Map();
    for (const product of list) {
      if (!product) continue;
      const upc = product.upc;
      const name = product.name.toLocaleLowerCase().replace(/\s+/g, ' ').trim();
      const key = upc ? `upc:${upc}` : name ? `name:${name}` : '';
      if (!key) continue;
      const existing = byIdentity.get(key);
      if (!existing) {
        byIdentity.set(key, product);
        results.push(product);
        continue;
      }
      existing.imageCandidates = [...new Set([
        ...(existing.imageCandidates || []),
        ...(product.imageCandidates || []),
        safeProductImage(product.image)
      ].filter(Boolean))];
      if (!existing.image && existing.imageCandidates.length) {
        existing.image = existing.imageCandidates[0];
        existing.baseImage = existing.image;
      }
      if (!existing.name && product.name) existing.name = product.name;
      if (!existing.uom && product.uom) existing.uom = product.uom;
      if (existing.mrp == null && product.mrp != null) existing.mrp = product.mrp;
    }
    return results;
  }

  // Query each independent catalog within its own rate limit, then merge and deduplicate results.
  async function queryOpenFacts(query, barcodeQuery) {
    const catalogs = [
      ['Open Food Facts', 'https://world.openfoodfacts.org'],
      ['Open Beauty Facts', 'https://world.openbeautyfacts.org'],
      ['Open Pet Food Facts', 'https://world.openpetfoodfacts.org'],
      ['Open Products Facts', 'https://world.openproductsfacts.org']
    ];
    const fields = 'code,product_name,product_name_en,brands,quantity,image_front_small_url,image_front_url,image_url';
    const responses = await Promise.allSettled(catalogs.map(async ([source, baseUrl]) => {
      if (barcodeQuery) {
        const url = `${baseUrl}/api/v2/product/${encodeURIComponent(query)}.json?fields=${fields}`;
        const payload = await fetchOpenFactsJson(url);
        const product = payload && payload.status === 1
          ? productFromOpenFacts(payload.product, source)
          : null;
        return product ? [product] : [];
      }
      const params = new URLSearchParams({
        search_terms: query, json: '1', page_size: '8', fields
      });
      const payload = await fetchOpenFactsJson(`${baseUrl}/cgi/search.pl?${params}`);
      return Array.isArray(payload && payload.products)
        ? payload.products.map(product => productFromOpenFacts(product, source)).filter(Boolean)
        : [];
    }));
    const items = [];
    let hadError = false;
    for (const response of responses) {
      if (response.status === 'fulfilled') items.push(...response.value);
      else hadError = true;
    }
    return { items: dedupeProducts(items), hadError };
  }

  // Name-based photo matches must be close, or we risk showing an unrelated product image.
  function findMatchingCatalogPhoto(product, candidates) {
    const normalizeName = value => String(value || '')
      .toLocaleLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    const productName = normalizeName(product.name);
    const productWords = new Set(productName.split(/\s+/).filter(word => word.length > 1));
    let bestMatch = null;
    let bestScore = 0;

    for (const candidate of candidates) {
      if (!candidate.image) continue;
      if (candidate.upc === product.upc) return candidate;
      const candidateName = normalizeName(candidate.name);
      if (candidateName === productName) return candidate;

      const candidateWords = new Set(candidateName.split(/\s+/).filter(word => word.length > 1));
      const overlap = [...productWords].filter(word => candidateWords.has(word)).length;
      const score = overlap / Math.max(productWords.size, candidateWords.size, 1);
      if (overlap >= 3 && score >= 0.72 && score > bestScore) {
        bestMatch = candidate;
        bestScore = score;
      }
    }
    return bestMatch;
  }

  async function queryUpcItemDb(query) {
    if (!/^\d{8,14}$/.test(query)) return [];
    const params = new URLSearchParams({ upc: query });
    const payload = await fetchJson(`https://api.upcitemdb.com/prod/trial/lookup?${params}`, 5000);
    return Array.isArray(payload && payload.items)
      ? dedupeProducts(payload.items.map(productFromUpcItemDb).filter(Boolean))
      : [];
  }

  // Cache both successful results and empty searches for a bounded period to reduce API traffic.
  function cacheKey(query) {
    return query.trim().toLocaleLowerCase();
  }

  function readCached(query) {
    const record = apiCache[cacheKey(query)];
    if (!record || Date.now() - record.at > CACHE_TTL || !Array.isArray(record.items)) return null;
    return record.items.map(item => normalizeProduct(item, item.source))
      .filter(Boolean).map(applySavedImageOverride);
  }

  function cacheResults(query, items) {
    apiCache[cacheKey(query)] = { at: Date.now(), items };
    const entries = Object.entries(apiCache).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_CACHE_ENTRIES);
    apiCache = Object.fromEntries(entries);
    writeStorage(CACHE_KEY, apiCache);
  }

  // For a local barcode without a photo, fetch only on explicit Search/Enter, never while typing.
  async function enrichLocalImage(product) {
    if ((product.image && !failedProductImageUpcs.has(product.upc))
      || imageOverrides[product.upc]
      || !$('live-api-toggle').checked
      || activeLookup) return;
    explicitPhotoLookupUpcs.delete(product.upc);
    const cached = readCached(product.upc);
    const cachedImage = cached && cached.find(item => item.upc === product.upc && item.image);
    if (cachedImage) {
      product.image = cachedImage.image;
      product.imageCandidates = cachedImage.imageCandidates || [cachedImage.image];
      product.baseImage = product.imageCandidates[0] || cachedImage.image;
      refreshSelectedProductImage(product);
      return;
    }

    activeLookup = true;
    $('search-submit').disabled = true;
    setSearchStatus('Looking for a product photo in open catalogs…', 'loading');
    $('photo-message').textContent = 'Checking the barcode in available product catalogs…';
    let apiItems = [];
    try {
      const openFactsResult = await queryOpenFacts(product.upc, true);
      apiItems = openFactsResult.items;
      let photoMatch = apiItems.find(item => item.upc === product.upc && item.image);
      let hadApiError = openFactsResult.hadError;

      if (!photoMatch) {
        const nameResult = await queryOpenFacts(product.name, false);
        apiItems = dedupeProducts(apiItems.concat(nameResult.items));
        hadApiError = hadApiError || nameResult.hadError;
        photoMatch = findMatchingCatalogPhoto(product, nameResult.items);
      }

      if (!photoMatch) {
        try {
          const backupItems = await queryUpcItemDb(product.upc);
          apiItems = dedupeProducts(apiItems.concat(backupItems));
          photoMatch = backupItems.find(item => item.upc === product.upc && item.image);
        } catch (error) {
          hadApiError = true;
          // A photo lookup is optional; the local product remains available without it.
        }
      }

      if (photoMatch) {
        product.image = photoMatch.image;
        product.imageCandidates = photoMatch.imageCandidates || [photoMatch.image];
        product.baseImage = product.imageCandidates[0] || photoMatch.image;
        failedProductImageUpcs.delete(product.upc);
        refreshSelectedProductImage(product);
        setSearchStatus(`Product photo found in ${photoMatch.source}.`, 'success');
      } else {
        setSearchStatus('No matching catalog photo found. Add your own photo in Product Database.', 'warning');
        $('photo-message').textContent = 'No photo was found in the available catalogs. You can upload one for this product.';
      }
      if (photoMatch || !hadApiError) cacheResults(product.upc, apiItems);
    } catch (error) {
      setSearchStatus('Photo lookup is unavailable. You can add a photo in Product Database.', 'warning');
      $('photo-message').textContent = 'Online photo lookup failed. Check your connection or upload a photo.';
    } finally {
      activeLookup = false;
      $('search-submit').disabled = false;
    }
  }

  function refreshSelectedProductImage(product) {
    if (currentVariants[currentVariantIndex]?.upc === product.upc) renderVariant();
    const historyEntry = history.find(item => item.upc === product.upc);
    if (historyEntry) {
      const historyImage = product.image.startsWith('data:image/') ? '' : product.image;
      history = history.map(item => item.upc === product.upc ? { ...item, image: historyImage } : item);
      if (writeStorage(HISTORY_KEY, history)) renderHistory();
    }
  }

  // Smart fallback order: exact/local match, cached external result, then live APIs if enabled.
  async function lookupWithFallback() {
    if (activeLookup) return;
    const query = searchInput.value.trim();
    if (!query) {
      searchInput.focus();
      return;
    }
    const localMatches = searchLocal(query);
    const exactLocal = /^\d+$/.test(query) && currentMode !== 'name'
      ? (currentMode === 'code' ? (byCode.get(query) || [])[0] : byUpc.get(query) || (byCode.get(query) || [])[0])
      : null;
    if (exactLocal) {
      explicitPhotoLookupUpcs.add(exactLocal.upc);
      selectProduct(exactLocal);
      enrichLocalImage(exactLocal);
      return;
    }
    if (localMatches.length) {
      if (localMatches.length === 1) {
        explicitPhotoLookupUpcs.add(localMatches[0].upc);
        selectProduct(localMatches[0]);
        enrichLocalImage(localMatches[0]);
      }
      else setSearchStatus(`${localMatches.length} local matches found. Choose one from the results.`, 'success');
      return;
    }
    if (currentMode === 'code') {
      setSearchStatus('No local item-code match. Switch to AUTO to check open barcode catalogs.', 'warning');
      return;
    }
    if (!$('live-api-toggle').checked) {
      setSearchStatus('No local match. Turn on live API fallback to search global catalogs.', 'warning');
      return;
    }
    const cached = readCached(query);
    if (cached) {
      if (cached.length) {
        renderSuggestions(cached);
        if (cached.length === 1) selectProduct(cached[0], true);
        setSearchStatus(`Showing ${cached.length} cached open-database result${cached.length === 1 ? '' : 's'}.`, 'success');
      } else {
        setSearchStatus('No product was found in the last live lookup. Try another name or barcode.', 'warning');
      }
      return;
    }
    activeLookup = true;
    setSearchStatus('Checking Open Food Facts and related open catalogs…', 'loading');
    $('search-submit').disabled = true;
    try {
      const barcodeQuery = currentMode === 'auto' && /^\d{8,14}$/.test(query);
      const openFactsResult = await queryOpenFacts(query, barcodeQuery);
      let found = openFactsResult.items.map(applySavedImageOverride);
      let hadApiError = openFactsResult.hadError;
      if (!found.length && barcodeQuery) {
        setSearchStatus('No Open*Facts match. Trying UPCitemdb trial lookup…', 'loading');
        try {
          found = await queryUpcItemDb(query);
        } catch (error) {
          found = [];
          hadApiError = true;
        }
      }
      found = dedupeProducts(found);
      if (!hadApiError) cacheResults(query, found);
      if (!found.length) {
        renderSuggestions([]);
        resultCard.classList.remove('show');
        setSearchStatus(
          hadApiError
            ? 'Some global catalogs are unavailable or rate-limited. Your local catalog remains available; try again later.'
            : 'No global result found. Add the product to your local database or import a backup.',
          'warning'
        );
        return;
      }
      renderSuggestions(found);
      if (found.length === 1) selectProduct(found[0], true);
      setSearchStatus(hadApiError
        ? `Found ${found.length} global result${found.length === 1 ? '' : 's'}; some catalogs were unavailable.`
        : `Found ${found.length} global result${found.length === 1 ? '' : 's'}. Results are cached on this device.`,
      hadApiError ? 'warning' : 'success');
    } catch (error) {
      renderSuggestions([]);
      setSearchStatus('Global APIs are unavailable right now. Your local catalog remains available.', 'warning');
    } finally {
      activeLookup = false;
      $('search-submit').disabled = false;
    }
  }

  // History is local-only and bounded; reopening a card returns to the Search tab.
  function renderHistory() {
    $('history-count').textContent = String(history.length);
    $('history-empty').hidden = history.length > 0;
    $('history-grid').innerHTML = history.map((product, index) => {
      const catalogImage = products.find(item => item.upc === product.upc && item.image)?.image;
      const imageUrl = safeProductImage(imageOverrides[product.upc] || catalogImage || product.image);
      return `
        <button class="history-card" type="button" data-index="${index}">
          <span class="history-thumb">${imageUrl ? `<img src="${escapeHtml(imageUrl)}" alt="" loading="lazy">` : '<span>No Photo</span>'}</span>
          <span class="history-info"><strong>${escapeHtml(product.name)}</strong><small>UPC ${escapeHtml(product.upc)} · ${escapeHtml(product.source || 'Local')}</small></span>
        </button>
      `;
    }).join('');
    $('history-grid').querySelectorAll('.history-card').forEach(card => {
      const productImage = card.querySelector('.history-thumb img');
      if (!productImage) return;
      const entry = history[Number(card.dataset.index)];
      const candidates = [...new Set([
        safeProductImage(imageOverrides[entry.upc]),
        ...(products.find(item => item.upc === entry.upc)?.imageCandidates || []),
        ...(entry.imageCandidates || []),
        safeProductImage(entry.image)
      ].filter(Boolean))];
      let candidateIndex = candidates.indexOf(productImage.src);
      if (candidateIndex < 0) candidateIndex = 0;
      productImage.onerror = () => {
        candidateIndex++;
        if (candidateIndex < candidates.length) productImage.src = candidates[candidateIndex];
        else productImage.parentElement.textContent = 'No Photo';
      };
    });
    $('history-grid').querySelectorAll('.history-card').forEach(button => {
      button.addEventListener('click', () => {
        const product = history[Number(button.dataset.index)];
        switchTab('panel-search');
        searchInput.value = product.upc;
        selectProduct(product, true);
      });
    });
  }

  // Built-in and shared rows are visible but read-only; only locally owned items get edit actions.
  function renderDatabase() {
    const query = $('database-filter').value.trim().toLocaleLowerCase();
    const matches = query
      ? products.filter(product => product.name.toLocaleLowerCase().includes(query) || product.code.includes(query) || product.upc.includes(query))
      : products;
    const visibleProducts = matches.slice(0, TABLE_LIMIT);
    $('database-rows').innerHTML = visibleProducts.map(product => {
      const localIndex = customList.findIndex(item => item.code === product.code && item.upc === product.upc);
      const actions = localIndex >= 0
        ? `<button class="table-action" type="button" data-action="edit" data-local-index="${localIndex}">Edit</button><button class="table-action danger" type="button" data-action="delete" data-local-index="${localIndex}">Delete</button>`
        : '<span class="read-only">Read only</span>';
      return `<tr>
        <td>${escapeHtml(product.name)}</td><td>${escapeHtml(product.code || '—')}</td><td>${escapeHtml(product.upc)}</td>
        <td>${escapeHtml(formatPrice(product.mrp))}</td><td>${escapeHtml(product.source)}</td><td class="table-actions">${actions}</td>
      </tr>`;
    }).join('');
    $('database-note').textContent = matches.length > TABLE_LIMIT
      ? `Showing ${TABLE_LIMIT} of ${matches.length.toLocaleString('en-IN')} matches. Refine the filter to see more.`
      : `${matches.length.toLocaleString('en-IN')} products shown.`;
  }

  function clearForm() {
    formImageUploadSequence++;
    $('product-form').reset();
    $('edit-index').value = '';
    $('save-product-btn').textContent = 'Save Product';
    $('form-message').textContent = '';
    $('f-image-file').value = '';
    $('image-upload-preview').hidden = true;
    $('image-upload-thumbnail').removeAttribute('src');
    $('image-upload-message').textContent = '';
    uploadedProductImage = '';
    originalProductImage = '';
  }

  function showFormImagePreview(imageData, isNewUpload) {
    const preview = $('image-upload-preview');
    const thumbnail = $('image-upload-thumbnail');
    if (!imageData) {
      preview.hidden = true;
      thumbnail.removeAttribute('src');
      return;
    }
    thumbnail.src = imageData;
    preview.hidden = false;
    preview.querySelector('strong').textContent = isNewUpload ? 'Product photo ready' : 'Current product photo';
  }

  function editProduct(index) {
    const product = customList[index];
    if (!product) return;
    $('edit-index').value = String(index);
    $('f-code').value = product.code;
    $('f-upc').value = product.upc;
    $('f-name').value = product.name;
    $('f-uom').value = product.uom;
    $('f-mrp').value = product.mrp == null ? '' : product.mrp;
    originalProductImage = safeProductImage(product.image);
    uploadedProductImage = '';
    $('f-image').value = safeImageUrl(product.image);
    $('f-image-file').value = '';
    $('image-upload-message').textContent = '';
    showFormImagePreview(originalProductImage, false);
    $('save-product-btn').textContent = 'Update Product';
    $('f-code').focus();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function saveInspectorPhoto(upc, photoData) {
    const next = { ...imageOverrides, [upc]: photoData };
    if (!writeStorage(IMAGE_OVERRIDES_KEY, next)) return false;
    imageOverrides = next;
    products.filter(item => item.upc === upc).forEach(item => {
      item.image = photoData;
      item.userImageOverride = true;
    });
    const selectedProduct = currentVariants.find(item => item.upc === upc);
    if (selectedProduct) {
      selectedProduct.image = photoData;
      selectedProduct.userImageOverride = true;
      renderVariant();
      addToHistory(selectedProduct);
    }
    return true;
  }

  function removeInspectorPhoto(upc) {
    const next = { ...imageOverrides };
    delete next[upc];
    if (!writeStorage(IMAGE_OVERRIDES_KEY, next)) return;
    imageOverrides = next;
    products.filter(item => item.upc === upc).forEach(item => {
      item.image = item.baseImage || '';
      item.userImageOverride = false;
    });
    const selectedProduct = currentVariants.find(item => item.upc === upc);
    if (selectedProduct) {
      selectedProduct.image = selectedProduct.baseImage || '';
      selectedProduct.userImageOverride = false;
      renderVariant();
      addToHistory(selectedProduct);
    }
    $('photo-message').textContent = 'Saved photo removed.';
  }

  function deleteProduct(index) {
    const product = customList[index];
    if (!product || !window.confirm(`Delete "${product.name}" from this device?`)) return;
    const next = customList.slice();
    next.splice(index, 1);
    if (!writeStorage(STORAGE_KEY, next)) return;
    customList = next;
    rebuildIndex();
    showToast('Product deleted from this device.');
  }

  function switchTab(panelId) {
    document.querySelectorAll('.tab').forEach(button => {
      const selected = button.dataset.panel === panelId;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-selected', String(selected));
    });
    document.querySelectorAll('.tab-panel').forEach(panel => {
      const selected = panel.id === panelId;
      panel.classList.toggle('active', selected);
      panel.hidden = !selected;
    });
    if (panelId === 'panel-database') renderDatabase();
    if (panelId === 'panel-history') renderHistory();
  }

  // Use the Android bridge when present, otherwise create a browser download without dependencies.
  function downloadFile(filename, content, type) {
    if (window.AndroidBridge && typeof window.AndroidBridge.saveFile === 'function') {
      window.AndroidBridge.saveFile(filename, content);
      return;
    }
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function csvEscape(value) {
    const text = String(value == null ? '' : value);
    return `"${text.replace(/"/g, '""')}"`;
  }

  function exportProducts(format) {
    if (!customList.length) {
      showToast('There are no saved products to export yet.');
      return;
    }
    if (format === 'json') {
      downloadFile('upc-finder-products.json', JSON.stringify(customList, null, 2), 'application/json');
    } else {
      const rows = [
        ['itemCode', 'upc', 'name', 'uom', 'mrp', 'image'],
        ...customList.map(product => [product.code, product.upc, product.name, product.uom, product.mrp ?? '', product.image || ''])
      ];
      downloadFile('upc-finder-products.csv', rows.map(row => row.map(csvEscape).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
    }
  }

  // Parse quoted CSV fields (including commas and escaped quotes) without a third-party library.
  function parseCsv(text) {
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (quoted && char === '"' && text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') {
        quoted = !quoted;
      } else if (char === ',' && !quoted) {
        row.push(cell);
        cell = '';
      } else if ((char === '\n' || char === '\r') && !quoted) {
        if (char === '\r' && text[index + 1] === '\n') index += 1;
        row.push(cell);
        if (row.some(value => value.trim())) rows.push(row);
        row = [];
        cell = '';
      } else {
        cell += char;
      }
    }
    row.push(cell);
    if (row.some(value => value.trim())) rows.push(row);
    if (!rows.length) return [];
    const headers = rows[0].map(value => value.trim().replace(/^\uFEFF/, '').toLowerCase().replace(/[\s_-]/g, ''));
    const aliases = {
      code: ['itemcode', 'code'], upc: ['upc', 'barcode', 'ean'],
      name: ['name', 'productname', 'title'], uom: ['uom', 'size', 'quantity'],
      mrp: ['mrp', 'price'], image: ['image', 'imageurl', 'image_url']
    };
    const headerIndex = Object.fromEntries(Object.entries(aliases).map(([key, choices]) => [
      key, headers.findIndex(header => choices.includes(header))
    ]));
    const hasHeader = headerIndex.upc >= 0 && headerIndex.name >= 0;
    const dataRows = hasHeader ? rows.slice(1) : rows;
    return dataRows.map(values => {
      if (!hasHeader) return normalizeProduct(values, 'Your product');
      return normalizeProduct(Object.fromEntries(Object.entries(headerIndex)
        .filter(([, index]) => index >= 0)
        .map(([key, index]) => [key, values[index]])), 'Your product');
    }).filter(product => product && /^\d+$/.test(product.code));
  }

  // Validate and deduplicate imports by barcode before committing the replacement storage list.
  async function importFile(file) {
    const message = $('import-message');
    message.textContent = '';
    try {
      const text = (await file.text()).replace(/^\uFEFF/, '');
      let incoming;
      if (file.name.toLowerCase().endsWith('.csv')) {
        incoming = parseCsv(text);
      } else {
        const parsed = JSON.parse(text);
        incoming = Array.isArray(parsed)
          ? parsed.map(row => normalizeProduct(row, 'Your product')).filter(product => product && /^\d+$/.test(product.code))
          : [];
      }
      if (!incoming.length) {
        message.textContent = 'No valid product rows found. Check the file format and required code, barcode, and name fields.';
        return;
      }
      const seen = new Set();
      const unique = incoming.filter(product => {
        if (seen.has(product.upc)) return false;
        seen.add(product.upc);
        return true;
      });
      const current = new Map(customList.map(product => [product.upc, product]));
      let added = 0;
      let updated = 0;
      for (const product of unique) {
        if (current.has(product.upc)) updated += 1;
        else added += 1;
        current.set(product.upc, { ...product, custom: true, source: 'Your product' });
      }
      const next = [...current.values()];
      if (!writeStorage(STORAGE_KEY, next)) return;
      customList = next;
      rebuildIndex();
      message.textContent = `Imported ${added} new product${added === 1 ? '' : 's'} and updated ${updated}.`;
    } catch (error) {
      message.textContent = 'Could not read this file. Use a valid JSON backup or CSV file.';
    } finally {
      $('import-file').value = '';
    }
  }

  // Shared sync is optional; local search remains available when the configured endpoint fails.
  function updateSyncStatus(state) {
    const status = $('sync-status-line');
    if (!syncUrl) {
      status.textContent = 'sync off';
      status.className = 'sync-status-line off';
    } else if (state === 'connecting') {
      status.textContent = 'syncing…';
      status.className = 'sync-status-line off';
    } else if (state === 'on') {
      status.textContent = '● live sync on';
      status.className = 'sync-status-line on';
    } else {
      status.textContent = 'sync unavailable — local mode';
      status.className = 'sync-status-line off';
    }
  }

  async function fetchSharedItems() {
    if (!syncUrl) return;
    updateSyncStatus('connecting');
    try {
      const response = await fetch(syncUrl);
      if (!response.ok) throw new Error(`Sync request failed (${response.status}).`);
      const data = await response.json();
      if (!Array.isArray(data)) throw new Error('Invalid shared item response.');
      sharedItems = data.map(item => normalizeProduct(item, 'Shared')).filter(Boolean);
      rebuildIndex();
      updateSyncStatus('on');
    } catch (error) {
      updateSyncStatus('error');
    }
  }

  // Camera scanning needs a secure browser context; initialization and shutdown are guarded.
  function openScanner(callback, title) {
    if (typeof Quagga === 'undefined') {
      showToast('Scanner library is unavailable. Check your connection and try again.');
      return;
    }
    activeScanCallback = callback;
    const session = ++scanSession;
    $('scan-title').textContent = title;
    $('scan-modal').classList.add('show');
    $('scan-status').textContent = 'Starting camera…';
    try {
      Quagga.init({
        inputStream: {
          type: 'LiveStream',
          target: $('scan-viewport'),
          constraints: { facingMode: 'environment', width: { min: 480 }, height: { min: 320 } }
        },
        locator: { patchSize: 'medium', halfSample: true },
        numOfWorkers: 2,
        frequency: 8,
        decoder: { readers: ['ean_reader', 'ean_8_reader', 'upc_reader', 'upc_e_reader', 'code_128_reader'] },
        locate: true
      }, error => {
        if (session !== scanSession) {
          try { Quagga.stop(); } catch (stopError) { /* Initialization may not have acquired the camera. */ }
          return;
        }
        if (error) {
          $('scan-status').textContent = 'Camera unavailable. Check permission and use HTTPS or localhost.';
          return;
        }
        Quagga.onDetected(onScanDetected);
        Quagga.start();
        scannerRunning = true;
        $('scan-status').textContent = 'Place a barcode inside the frame…';
      });
    } catch (error) {
      $('scan-status').textContent = 'Camera could not be started. Check browser permission.';
    }
  }

  let lastScannedCode = '';
  let repeatedScanCount = 0;
  function onScanDetected(result) {
    const code = result && result.codeResult && result.codeResult.code;
    if (!code) return;
    if (code === lastScannedCode) repeatedScanCount += 1;
    else {
      lastScannedCode = code;
      repeatedScanCount = 1;
    }
    if (repeatedScanCount < 2) return;
    const callback = activeScanCallback;
    stopScanner();
    if (callback) callback(code);
  }

  function stopScanner() {
    scanSession += 1;
    if (typeof Quagga !== 'undefined') {
      try { Quagga.offDetected(onScanDetected); } catch (error) { /* Scanner may not have initialized. */ }
      if (scannerRunning) {
        try { Quagga.stop(); } catch (error) { /* Camera may already be stopped. */ }
      }
    }
    scannerRunning = false;
    activeScanCallback = null;
    $('scan-modal').classList.remove('show');
  }

  function handleScannedSearch(code) {
    searchInput.value = code;
    switchTab('panel-search');
    runLocalSearch();
    lookupWithFallback();
  }

  function handleScannedProductForm(code) {
    $('f-upc').value = code;
    const existing = byUpc.get(code);
    if (existing) {
      $('f-code').value = existing.code;
      $('f-name').value = existing.name;
      $('f-uom').value = existing.uom;
      $('f-mrp').value = existing.mrp == null ? '' : existing.mrp;
      $('f-image').value = existing.image || '';
      $('form-message').textContent = 'Existing product matched. Review the fields before saving your local copy.';
    } else {
      $('form-message').textContent = 'Barcode filled. Add the item code and product name.';
      $('f-code').focus();
    }
  }

  function playBeep() {
    if (!soundOn) return;
    try {
      const context = new (window.AudioContext || window.webkitAudioContext)();
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = 'square';
      oscillator.frequency.value = 1350;
      gain.gain.value = 0.05;
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start();
      oscillator.stop(context.currentTime + 0.09);
      oscillator.onended = () => context.close();
    } catch (error) {
      showToast('Audio feedback is unavailable in this browser.');
    }
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    const copied = document.execCommand('copy');
    textarea.remove();
    if (!copied) throw new Error('Copy was rejected.');
  }

  // JsBarcode produces SVG; rasterize it locally to PNG so barcode downloads need no upload service.
  function downloadBarcode() {
    const svg = $('barcode-svg');
    if (!svg.children.length) {
      showToast('There is no barcode to download.');
      return;
    }
    const serialized = new XMLSerializer().serializeToString(svg);
    const blob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const bitmap = new Image();
    bitmap.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.naturalWidth * 2;
      canvas.height = bitmap.naturalHeight * 2;
      const context = canvas.getContext('2d');
      if (!context) {
        URL.revokeObjectURL(url);
        showToast('Barcode image could not be created.');
        return;
      }
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(png => {
        URL.revokeObjectURL(url);
        if (!png) {
          showToast('Barcode image could not be exported.');
          return;
        }
        const pngUrl = URL.createObjectURL(png);
        const link = document.createElement('a');
        link.href = pngUrl;
        link.download = `barcode-${$('upc-text').textContent}.png`;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(pngUrl), 1000);
      }, 'image/png');
    };
    bitmap.onerror = () => {
      URL.revokeObjectURL(url);
      showToast('Barcode image could not be created.');
    };
    bitmap.src = url;
  }

  // Event handlers stay at the bottom so markup IDs are easy to audit against this file.
  document.querySelectorAll('.tab').forEach(button => {
    button.addEventListener('click', () => switchTab(button.dataset.panel));
  });
  searchModeButtons.forEach(button => button.addEventListener('click', () => {
    searchModeButtons.forEach(item => item.classList.toggle('active', item === button));
    currentMode = button.dataset.mode;
    runLocalSearch();
  }));
  $('search-input').addEventListener('input', runLocalSearch);
  $('search-submit').addEventListener('click', lookupWithFallback);
  $('search-input').addEventListener('keydown', event => {
    const buttons = [...suggestionBox.querySelectorAll('.sugg-item')];
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      highlightedSuggestion = Math.max(0, Math.min(Math.max(buttons.length - 1, 0), highlightedSuggestion + delta));
      buttons.forEach((button, index) => button.classList.toggle('hl', index === highlightedSuggestion));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (highlightedSuggestion >= 0 && currentSuggestions[highlightedSuggestion]) {
        selectProduct(currentSuggestions[highlightedSuggestion], true);
      } else if (currentSuggestions.length) {
        selectProduct(currentSuggestions[0], true);
      } else {
        lookupWithFallback();
      }
    } else if (event.key === 'Escape') {
      searchInput.value = '';
      runLocalSearch();
    }
  });
  document.addEventListener('click', event => {
    if (!event.target.closest('.search-wrap')) suggestionBox.classList.remove('show');
  });
  $('copy-btn').addEventListener('click', async () => {
    const product = currentVariants[currentVariantIndex];
    if (!product) return;
    try {
      await copyText(product.upc);
      showToast('Barcode copied.');
    } catch (error) {
      showToast('Copy failed. Select the barcode text manually.');
    }
  });
  $('download-barcode-btn').addEventListener('click', downloadBarcode);
  $('find-product-photo-btn').addEventListener('click', () => {
    const product = currentVariants[currentVariantIndex];
    if (!product) return;
    if (!$('live-api-toggle').checked) {
      setSearchStatus('Turn on live API fallback to search for a product photo.', 'warning');
      return;
    }
    failedProductImageUpcs.add(product.upc);
    explicitPhotoLookupUpcs.add(product.upc);
    enrichLocalImage(product);
  });
  $('choose-inspector-image-btn').addEventListener('click', () => $('inspector-image-file').click());
  $('inspector-image-file').addEventListener('change', async event => {
    const file = event.target.files && event.target.files[0];
    const product = currentVariants[currentVariantIndex];
    if (!file || !product) return;
    $('photo-message').textContent = 'Optimizing photo…';
    try {
      const photoData = await compressImageFile(file);
      if (currentVariants[currentVariantIndex]?.upc !== product.upc) {
        $('photo-message').textContent = 'Selection changed before the photo finished. Select the product again to add its photo.';
      } else if (saveInspectorPhoto(product.upc, photoData)) {
        $('photo-message').textContent = 'Photo saved on this device.';
        showToast('Product photo saved locally.');
      }
    } catch (error) {
      $('photo-message').textContent = error.message;
    } finally {
      event.target.value = '';
    }
  });
  $('remove-product-photo-btn').addEventListener('click', () => {
    const product = currentVariants[currentVariantIndex];
    if (product && imageOverrides[product.upc]) removeInspectorPhoto(product.upc);
  });
  $('f-image-file').addEventListener('change', async event => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    const sequence = ++formImageUploadSequence;
    $('save-product-btn').disabled = true;
    $('image-upload-message').textContent = 'Optimizing photo…';
    try {
      const photoData = await compressImageFile(file);
      if (sequence !== formImageUploadSequence) return;
      uploadedProductImage = photoData;
      showFormImagePreview(uploadedProductImage, true);
      $('image-upload-message').textContent = 'Photo optimized and ready to save.';
    } catch (error) {
      if (sequence === formImageUploadSequence) {
        $('image-upload-message').textContent = error.message;
        event.target.value = '';
      }
    } finally {
      if (sequence === formImageUploadSequence) $('save-product-btn').disabled = false;
    }
  });
  $('remove-image-btn').addEventListener('click', () => {
    formImageUploadSequence++;
    $('save-product-btn').disabled = false;
    uploadedProductImage = '';
    originalProductImage = '';
    $('f-image').value = '';
    $('f-image-file').value = '';
    showFormImagePreview('');
    $('image-upload-message').textContent = 'Photo removed from this form.';
  });
  $('open-scan-btn').addEventListener('click', () => openScanner(handleScannedSearch, 'Point camera at a barcode'));
  $('scan-fill-btn').addEventListener('click', () => openScanner(handleScannedProductForm, 'Scan barcode for the product form'));
  $('close-scan-btn').addEventListener('click', stopScanner);
  $('sound-toggle').addEventListener('click', () => {
    soundOn = !soundOn;
    $('sound-toggle').classList.toggle('on', soundOn);
    $('sound-toggle').setAttribute('aria-pressed', String(soundOn));
  });
  $('product-form').addEventListener('reset', () => {
    formImageUploadSequence++;
    $('save-product-btn').disabled = false;
    $('edit-index').value = '';
    $('save-product-btn').textContent = 'Save Product';
    $('form-message').textContent = '';
    uploadedProductImage = '';
    originalProductImage = '';
    $('image-upload-preview').hidden = true;
    $('image-upload-thumbnail').removeAttribute('src');
    $('image-upload-message').textContent = '';
  });
  $('product-form').addEventListener('submit', async event => {
    event.preventDefault();
    const code = $('f-code').value.trim();
    const upc = $('f-upc').value.trim();
    const name = $('f-name').value.trim();
    const mrpText = $('f-mrp').value.trim();
    const imageUrl = $('f-image').value.trim();
    if (!/^\d+$/.test(code) || !/^\d+$/.test(upc) || !name) {
      $('form-message').textContent = 'Item code and barcode must contain digits only; product name is required.';
      return;
    }
    if (mrpText && (!Number.isFinite(Number(mrpText)) || Number(mrpText) < 0)) {
      $('form-message').textContent = 'Enter a valid non-negative price.';
      return;
    }
    if (imageUrl && !safeImageUrl(imageUrl)) {
      $('form-message').textContent = 'Image URL must use HTTP or HTTPS.';
      return;
    }
    const product = {
      code, upc, name, uom: $('f-uom').value.trim(),
      mrp: mrpText ? Number(mrpText) : null,
      image: uploadedProductImage || safeImageUrl(imageUrl) || originalProductImage,
      custom: true, source: 'Your product'
    };
    const editIndex = $('edit-index').value;
    const next = customList.slice();
    if (editIndex === '') next.push(product);
    else next[Number(editIndex)] = product;
    if (!writeStorage(STORAGE_KEY, next)) return;
    customList = next;
    // Initial bootstrap builds local indexes, restores history, and starts only the configured sync.
    rebuildIndex();
    clearForm();
    $('form-message').textContent = 'Saved locally on this device.';
    if (syncUrl) {
      try {
        const response = await fetch(syncUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(product)
        });
        if (!response.ok) throw new Error(`Sync request failed (${response.status}).`);
        showToast('Product saved locally and sent to shared sync.');
        fetchSharedItems();
      } catch (error) {
        showToast('Saved locally. Shared sync is unavailable.');
      }
    } else {
      showToast('Product saved locally.');
    }
  });
  $('database-filter').addEventListener('input', renderDatabase);
  $('database-rows').addEventListener('click', event => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const index = Number(button.dataset.localIndex);
    if (button.dataset.action === 'edit') editProduct(index);
    else deleteProduct(index);
  });
  $('clear-history-btn').addEventListener('click', () => {
    history = [];
    if (writeStorage(HISTORY_KEY, history)) {
      renderHistory();
      showToast('Lookup history cleared.');
    }
  });
  $('export-json-btn').addEventListener('click', () => exportProducts('json'));
  $('export-csv-btn').addEventListener('click', () => exportProducts('csv'));
  $('import-file').addEventListener('change', event => {
    const file = event.target.files && event.target.files[0];
    if (file) importFile(file);
  });
  $('sync-link').addEventListener('click', () => {
    $('f-sync-url').value = syncUrl;
    $('sync-err').style.display = 'none';
    $('sync-modal').classList.add('show');
  });
  $('sync-modal').addEventListener('click', event => {
    if (event.target === $('sync-modal')) $('sync-modal').classList.remove('show');
  });
  $('sync-save-btn').addEventListener('click', () => {
    const value = $('f-sync-url').value.trim();
    let parsed;
    try { parsed = new URL(value); } catch (error) { parsed = null; }
    if (!parsed || parsed.protocol !== 'https:' || parsed.hostname !== 'script.google.com') {
      $('sync-err').textContent = 'Enter a valid Google Apps Script URL beginning with https://script.google.com/.';
      $('sync-err').style.display = 'block';
      return;
    }
    syncUrl = value;
    try {
      localStorage.setItem(SYNC_URL_KEY, syncUrl);
    } catch (error) {
      showToast('Sync URL could not be saved in browser storage.');
      return;
    }
    $('sync-modal').classList.remove('show');
    fetchSharedItems();
  });
  $('sync-remove-btn').addEventListener('click', () => {
    syncUrl = '';
    try { localStorage.removeItem(SYNC_URL_KEY); } catch (error) {
      showToast('Sync URL could not be removed from browser storage.');
      return;
    }
    sharedItems = [];
    rebuildIndex();
    updateSyncStatus();
    $('sync-modal').classList.remove('show');
    showToast('Shared sync removed. Local products remain available.');
  });

  rebuildIndex();
  renderHistory();
  updateSyncStatus();
  if (syncUrl) fetchSharedItems();
  window.setInterval(() => { if (syncUrl) fetchSharedItems(); }, 15000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && syncUrl) fetchSharedItems();
  });
  window.addEventListener('focus', () => { if (syncUrl) fetchSharedItems(); });
})();
