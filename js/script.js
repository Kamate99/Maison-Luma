/* ==========================================================================
   MAISON LUMA — Logique de la boutique (JavaScript natif, sans dépendance)
   Sommaire :
     1. Configuration (taux, seuils, frais — seul endroit à modifier)
     2. État de l'application et références DOM
     3. Utilitaires
     4. API : récupération des produits
     5. Catalogue : affichage, recherche, filtres
     6. Panier : logique et persistance (LocalStorage)
     7. Calculs des montants
     8. Affichage du panier
     9. Panier coulissant et modale (focus, clavier)
    10. Notifications
    11. Initialisation
   ========================================================================== */
'use strict';

/* ==========================================================================
   1. CONFIGURATION
   Les valeurs de taxe et de livraison sont des PARAMÈTRES DE SIMULATION.
   Les montants sont exprimés dans la devise renvoyée par FakeStoreAPI (USD) :
   aucune conversion monétaire n'est appliquée.
   ========================================================================== */
const CONFIG = {
  API_PRODUCTS: 'https://fakestoreapi.com/products',
  API_CATEGORIES: 'https://fakestoreapi.com/products/categories',
  API_TIMEOUT_MS: 10000,

  LOCALE: 'fr-FR',
  CURRENCY: 'USD',

  TAX_RATE: 0.20,                    // Taux de taxe simulé (20 %)
  SHIPPING_FEE: 9.99,                // Frais de livraison simulés
  FREE_SHIPPING_THRESHOLD: 150,      // Livraison offerte à partir de ce sous-total
  MAX_QTY_PER_ITEM: 99,

  STORAGE_KEY: 'maison-luma:panier:v1',
  TOP_RATED_MIN: 4.5,                // Note minimale du badge « Mieux noté »
  TOAST_DURATION_MS: 3500,
  SEARCH_DEBOUNCE_MS: 150,

  // Correspondance catégories API → filtres français de l'interface
  CATEGORY_GROUPS: {
    'electronics':      { key: 'electronique', label: 'Électronique' },
    'jewelery':         { key: 'bijoux',       label: 'Bijoux' },
    "men's clothing":   { key: 'vetements',    label: 'Vêtements' },
    "women's clothing": { key: 'vetements',    label: 'Vêtements' },
  },
};

/* ==========================================================================
   2. ÉTAT ET RÉFÉRENCES DOM
   ========================================================================== */
const state = {
  products: [],          // Produits retournés par l'API
  groups: [],            // Filtres de catégories [{key, label}]
  category: 'all',       // Filtre actif
  query: '',             // Recherche active
  cart: [],              // [{ id, title, price, image, category, qty }]
  lastFocus: null,       // Élément à refocaliser à la fermeture d'une couche
  isOrdering: false,     // Protège contre la double validation
};

const $ = (id) => document.getElementById(id);
const dom = {
  grid: $('product-grid'), stateBox: $('state-box'), count: $('result-count'),
  search: $('search-input'), filters: $('filters'), heroStats: $('hero-stats'),
  cartToggle: $('cart-toggle'), cartCount: $('cart-count'), cartStatus: $('cart-status'),
  drawer: $('cart-drawer'), overlay: $('overlay'), cartClose: $('cart-close'),
  cartBody: $('cart-body'), cartFoot: $('cart-foot'), freeShip: $('free-ship'),
  checkout: $('checkout-btn'), taxLabel: $('tax-label'),
  modal: $('modal'), modalDialog: $('modal-dialog'), modalContent: $('modal-content'),
  toasts: $('toast-region'),
  background: ['site-header', 'main', 'infos'].map($),   // Zones rendues inertes sous une couche
};

/* ==========================================================================
   3. UTILITAIRES
   ========================================================================== */
const moneyFormat = new Intl.NumberFormat(CONFIG.LOCALE, { style: 'currency', currency: CONFIG.CURRENCY });

/** Formate un montant exprimé en centimes (évite les erreurs d'arrondi flottant). */
const formatMoney = (cents) => moneyFormat.format(cents / 100);
const toCents = (amount) => Math.round(amount * 100);

/** Échappe le texte venant de l'API avant insertion dans le HTML. */
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Normalise un texte pour la recherche (minuscules, sans accents). */
const normalize = (s) => String(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();

const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

function debounce(fn, delay) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), delay); };
}

/** Retourne le groupe d'interface d'une catégorie API (gère les catégories inconnues). */
function getCategoryGroup(rawCategory) {
  return CONFIG.CATEGORY_GROUPS[rawCategory] || {
    key: rawCategory,
    label: rawCategory.charAt(0).toUpperCase() + rawCategory.slice(1),
  };
}

/* ---- Images : local (hors ligne) → URL distante de l'API → illustration de secours ---- */
const PLACEHOLDER = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="#F0EEEC"/>' +
  '<path d="M30 84l20-24 14 16 10-12 16 20z" fill="#D6D3D1"/><circle cx="44" cy="42" r="8" fill="#D6D3D1"/></svg>');

/** Chemin local d'une image : le nom du fichier de l'URL API, assaini, dans assets/images. */
function localImagePath(remoteUrl) {
  try {
    const file = decodeURIComponent(new URL(remoteUrl).pathname.split('/').pop());
    return `assets/images/${file.replace(/[^a-zA-Z0-9.]+/g, '_')}`;
  } catch { return PLACEHOLDER; }
}

const productImage = (p, size, extra = '') =>
  `<img src="${escapeHtml(localImagePath(p.image))}" data-remote="${escapeHtml(p.image)}" data-step="0" alt="${escapeHtml(p.title)}" width="${size}" height="${size}" ${extra}>`;

/** Gère les images défectueuses en cascade (l'événement « error » ne remonte pas : capture). */
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.dataset.remote) return;
  if (img.dataset.step === '0') { img.dataset.step = '1'; img.src = img.dataset.remote; }
  else if (img.dataset.step === '1') { img.dataset.step = '2'; img.src = PLACEHOLDER; }
}, true);

/* ==========================================================================
   4. API
   ========================================================================== */

/** Requête JSON avec délai maximal ; lève une erreur si la réponse n'est pas valide. */
async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.API_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally { clearTimeout(timer); }
}

const isValidProduct = (p) => p && Number.isFinite(p.id) && typeof p.title === 'string'
  && Number.isFinite(p.price) && typeof p.category === 'string' && typeof p.image === 'string';

/** Récupère les produits depuis FakeStoreAPI (seules les données réelles sont utilisées). */
async function fetchProducts() {
  const data = await fetchJson(CONFIG.API_PRODUCTS);
  if (!Array.isArray(data)) throw new Error('Format inattendu');
  return data.filter(isValidProduct);
}

/** Récupère les catégories ; en cas d'échec, elles sont déduites des produits. */
async function fetchCategories(products) {
  try {
    const list = await fetchJson(CONFIG.API_CATEGORIES);
    if (Array.isArray(list) && list.length) return list;
  } catch { /* repli ci-dessous */ }
  return [...new Set(products.map((p) => p.category))];
}

/* ==========================================================================
   5. CATALOGUE
   ========================================================================== */

/** Étoiles de notation : la couche dorée est tronquée au pourcentage de la note réelle. */
function ratingHtml(rating) {
  if (!rating || !Number.isFinite(rating.rate)) return '<div class="rating"><span>Pas encore d\'avis</span></div>';
  const stars = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-star"/></svg>'.repeat(5);
  const count = Number.isFinite(rating.count) ? rating.count : 0;
  const label = `Note de ${rating.rate} sur 5, ${plural(count, 'avis', 'avis')}`;
  return `<div class="rating" role="img" aria-label="${label}">
    <span class="stars"><span>${stars}</span><span class="stars-fill" style="width:${(rating.rate / 5) * 100}%">${stars}</span></span>
    <span aria-hidden="true">${rating.rate.toFixed(1)} (${count})</span></div>`;
}

function productCardHtml(p, index) {
  const group = getCategoryGroup(p.category);
  const topRated = p.rating && p.rating.rate >= CONFIG.TOP_RATED_MIN;
  return `<article class="card" style="--i:${Math.min(index, 12)}">
    <div class="card-media">
      ${productImage(p, 240, 'loading="lazy"')}
      <div class="badges"><span class="badge">${escapeHtml(group.label)}</span>${topRated ? '<span class="badge badge-accent">Mieux noté</span>' : ''}</div>
    </div>
    <div class="card-body">
      <h3 class="card-title">${escapeHtml(p.title)}</h3>
      ${ratingHtml(p.rating)}
      <div class="card-foot">
        <span class="price">${formatMoney(toCents(p.price))}</span>
        <button class="btn btn-primary add-btn" type="button" data-add="${p.id}" aria-label="Ajouter ${escapeHtml(p.title)} au panier">
          <svg class="icon" aria-hidden="true"><use href="#i-plus"/></svg><span>Ajouter</span></button>
      </div>
    </div></article>`;
}

/** Affiche une liste de produits ; gère l'état « aucun résultat ». */
function displayProducts(list) {
  dom.grid.setAttribute('aria-busy', 'false');
  if (!list.length) {
    dom.grid.innerHTML = '';
    showStateBox({
      icon: 'i-search', title: 'Aucun produit trouvé',
      text: 'Aucun article ne correspond à votre recherche. Essayez un autre mot-clé ou une autre catégorie.',
      action: { label: 'Réinitialiser les filtres', id: 'reset-filters' },
    });
    return;
  }
  hideStateBox();
  dom.grid.innerHTML = list.map(productCardHtml).join('');
}

/** Filtre par catégorie (clé d'interface, « all » = tout le catalogue). */
const filterProducts = (list, key) =>
  key === 'all' ? list : list.filter((p) => getCategoryGroup(p.category).key === key);

/** Recherche par nom, insensible à la casse et aux accents. */
function searchProducts(list, query) {
  const q = normalize(query);
  return q ? list.filter((p) => normalize(p.title).includes(q)) : list;
}

/** Applique recherche + catégorie, puis met à jour la grille et le compteur. */
function applyFilters() {
  const results = searchProducts(filterProducts(state.products, state.category), state.query);
  displayProducts(results);
  const group = state.groups.find((g) => g.key === state.category);
  let text = plural(results.length, 'produit', 'produits');
  if (group) text += ` dans « ${group.label} »`;
  if (state.query.trim()) text += ` pour « ${state.query.trim()} »`;
  dom.count.textContent = text;
}

function renderFilters() {
  const all = [{ key: 'all', label: 'Tous' }, ...state.groups];
  dom.filters.innerHTML = all.map((g) =>
    `<button class="chip" type="button" data-category="${escapeHtml(g.key)}" aria-pressed="${g.key === state.category}">${escapeHtml(g.label)}</button>`).join('');
}

function resetFilters() {
  state.category = 'all'; state.query = ''; dom.search.value = '';
  renderFilters(); applyFilters();
}

/* ---- États de chargement, d'erreur et de résultat vide ---- */
function showSkeletons() {
  dom.grid.setAttribute('aria-busy', 'true');
  dom.count.textContent = 'Chargement des produits…';
  dom.grid.innerHTML = '<div class="skeleton"><i></i><i></i><i></i></div>'.repeat(8);
  hideStateBox();
}

function showStateBox({ icon, title, text, action }) {
  dom.stateBox.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#${icon}"/></svg><h3>${title}</h3><p>${text}</p>` +
    (action ? `<button class="btn btn-ghost" type="button" id="${action.id}">${action.label}</button>` : '');
  dom.stateBox.hidden = false;
}
const hideStateBox = () => { dom.stateBox.hidden = true; dom.stateBox.innerHTML = ''; };

/** Charge le catalogue complet (produits + catégories) et initialise l'interface. */
async function loadCatalogue() {
  showSkeletons();
  try {
    state.products = await fetchProducts();
    if (!state.products.length) throw new Error('Catalogue vide');
    const rawCategories = await fetchCategories(state.products);

    // Regroupe les catégories API sous leurs filtres français (sans doublon)
    const seen = new Map();
    rawCategories.forEach((raw) => { const g = getCategoryGroup(raw); if (!seen.has(g.key)) seen.set(g.key, g); });
    state.groups = [...seen.values()];

    dom.heroStats.textContent = `${plural(state.products.length, 'produit', 'produits')} · ${plural(state.groups.length, 'catégorie', 'catégories')}`;
    renderFilters(); applyFilters();
  } catch (err) {
    console.error('Erreur de chargement du catalogue :', err);
    dom.grid.innerHTML = ''; dom.grid.setAttribute('aria-busy', 'false');
    dom.count.textContent = '';
    showStateBox({
      icon: 'i-alert', title: 'Impossible de charger les produits',
      text: 'La connexion au service de produits (FakeStoreAPI) a échoué. Vérifiez votre connexion Internet puis réessayez.',
      action: { label: 'Réessayer', id: 'retry-load' },
    });
  }
}

/* ==========================================================================
   6. PANIER : LOGIQUE ET PERSISTANCE
   ========================================================================== */

/** Ajoute un produit (ou incrémente sa quantité s'il est déjà présent). */
function addToCart(productId) {
  const product = state.products.find((p) => p.id === productId);
  if (!product) return false;
  const line = state.cart.find((i) => i.id === productId);
  if (line) {
    if (line.qty >= CONFIG.MAX_QTY_PER_ITEM) { showToast(`Quantité maximale atteinte (${CONFIG.MAX_QTY_PER_ITEM}).`, 'alert'); return false; }
    line.qty += 1;
  } else {
    state.cart.push({ id: product.id, title: product.title, price: product.price, image: product.image, category: product.category, qty: 1 });
  }
  saveCart(); updateCartDisplay({ bump: true });
  showToast(`${product.title} ajouté au panier`);
  return true;
}

function removeFromCart(productId) {
  state.cart = state.cart.filter((i) => i.id !== productId);
  saveCart(); updateCartDisplay();
}

/** Modifie la quantité d'une ligne (delta = ±1). La quantité reste comprise entre 1 et le maximum. */
function updateQuantity(productId, delta) {
  const line = state.cart.find((i) => i.id === productId);
  if (!line) return;
  const next = line.qty + delta;
  if (next < 1 || next > CONFIG.MAX_QTY_PER_ITEM) return;
  line.qty = next;
  saveCart(); updateCartDisplay({ tickId: productId });
}

function clearCart() { state.cart = []; saveCart(); updateCartDisplay(); }

const cartItemCount = () => state.cart.reduce((n, i) => n + i.qty, 0);

/** Sauvegarde le panier dans LocalStorage (silencieux si le stockage est indisponible). */
function saveCart() {
  try { localStorage.setItem(CONFIG.STORAGE_KEY, JSON.stringify(state.cart)); }
  catch (err) { console.warn('Sauvegarde du panier impossible :', err); }
}

/** Relit le panier sauvegardé en écartant toute ligne invalide ou corrompue. */
function loadCart() {
  try {
    const data = JSON.parse(localStorage.getItem(CONFIG.STORAGE_KEY) || '[]');
    state.cart = Array.isArray(data) ? data.filter((i) => i && Number.isFinite(i.id) && typeof i.title === 'string'
      && Number.isFinite(i.price) && Number.isInteger(i.qty) && i.qty >= 1 && i.qty <= CONFIG.MAX_QTY_PER_ITEM) : [];
  } catch { state.cart = []; }
}

/* ==========================================================================
   7. CALCULS DES MONTANTS (en centimes, à partir des prix et quantités réels)
   ========================================================================== */
const calculateSubtotal = () => state.cart.reduce((sum, i) => sum + toCents(i.price) * i.qty, 0);
const calculateTax = () => Math.round(calculateSubtotal() * CONFIG.TAX_RATE);

/** Livraison offerte au-delà du seuil ; aucun frais pour un panier vide. */
function calculateShipping() {
  const subtotal = calculateSubtotal();
  if (subtotal === 0 || subtotal >= toCents(CONFIG.FREE_SHIPPING_THRESHOLD)) return 0;
  return toCents(CONFIG.SHIPPING_FEE);
}
const calculateTotal = () => calculateSubtotal() + calculateTax() + calculateShipping();

/* ==========================================================================
   8. AFFICHAGE DU PANIER
   ========================================================================== */
function cartItemHtml(i) {
  const t = escapeHtml(i.title);
  return `<li class="cart-item">
    ${productImage(i, 72)}
    <div>
      <p class="cart-item-title">${t}</p>
      <p class="cart-item-unit">${formatMoney(toCents(i.price))} l'unité</p>
      <div class="cart-item-row">
        <div class="qty" role="group" aria-label="Quantité de ${t}">
          <button type="button" data-qty="-1" data-id="${i.id}" aria-label="Diminuer la quantité" ${i.qty <= 1 ? 'disabled' : ''}><svg class="icon" aria-hidden="true"><use href="#i-minus"/></svg></button>
          <output data-out="${i.id}">${i.qty}</output>
          <button type="button" data-qty="1" data-id="${i.id}" aria-label="Augmenter la quantité" ${i.qty >= CONFIG.MAX_QTY_PER_ITEM ? 'disabled' : ''}><svg class="icon" aria-hidden="true"><use href="#i-plus"/></svg></button>
        </div>
        <span class="line-total">${formatMoney(toCents(i.price) * i.qty)}</span>
      </div>
      <button class="remove-btn" type="button" data-remove="${i.id}" aria-label="Supprimer ${t} du panier"><svg class="icon" aria-hidden="true"><use href="#i-trash"/></svg>Supprimer</button>
    </div></li>`;
}

/** Met à jour le compteur, la liste, les montants et la progression vers la livraison offerte. */
function updateCartDisplay({ bump = false, tickId = null } = {}) {
  const count = cartItemCount();
  const countText = count ? plural(count, 'article', 'articles') : 'aucun article';

  // Compteur de navigation + annonce contextuelle pour les lecteurs d'écran
  dom.cartCount.textContent = count;
  dom.cartCount.dataset.empty = String(count === 0);
  dom.cartToggle.setAttribute('aria-label', `Ouvrir le panier, ${countText}`);
  dom.cartStatus.textContent = `Panier : ${countText}`;
  if (bump) { dom.cartCount.classList.remove('bump'); void dom.cartCount.offsetWidth; dom.cartCount.classList.add('bump'); }

  if (!state.cart.length) {
    dom.cartBody.innerHTML = `<div class="cart-empty"><svg class="icon" aria-hidden="true"><use href="#i-bag"/></svg>
      <h3>Votre panier est vide</h3><p>Ajoutez des articles depuis le catalogue pour les retrouver ici.</p>
      <button class="btn btn-ghost" type="button" id="browse-btn">Parcourir le catalogue</button></div>`;
    dom.cartFoot.hidden = true;
    return;
  }

  dom.cartBody.innerHTML = `<ul class="cart-list">${state.cart.map(cartItemHtml).join('')}</ul>`;
  if (tickId !== null) dom.cartBody.querySelector(`[data-out="${tickId}"]`)?.classList.add('tick');
  dom.cartFoot.hidden = false;

  const subtotal = calculateSubtotal();
  const shipping = calculateShipping();
  const threshold = toCents(CONFIG.FREE_SHIPPING_THRESHOLD);
  $('total-subtotal').textContent = formatMoney(subtotal);
  $('total-tax').textContent = formatMoney(calculateTax());
  $('total-shipping').textContent = shipping === 0 ? 'Offerte' : formatMoney(shipping);
  $('total-grand').textContent = formatMoney(calculateTotal());
  dom.taxLabel.textContent = `Taxes (${Math.round(CONFIG.TAX_RATE * 100)} %)`;

  dom.freeShip.innerHTML = (shipping === 0
    ? '<strong>Livraison offerte</strong> pour cette commande.'
    : `Plus que <strong>${formatMoney(threshold - subtotal)}</strong> pour profiter de la livraison offerte.`) +
    `<div class="bar" aria-hidden="true"><span style="--p:${Math.min(subtotal / threshold, 1)}"></span></div>`;
}

/* ==========================================================================
   9. PANIER COULISSANT ET MODALE
   ========================================================================== */
const FOCUSABLE = 'a[href], button:not([disabled]), input, [tabindex]:not([tabindex="-1"])';

/** Bloque le défilement et rend la page inerte (souris, clavier, lecteurs d'écran). */
function lockPage(locked) {
  dom.background.forEach((el) => { el.inert = locked; });
  document.body.classList.toggle('no-scroll', locked);
}

/** Garde le focus à l'intérieur d'une couche ouverte (Tab / Maj+Tab). */
function trapFocus(e, container) {
  if (e.key !== 'Tab') return;
  const items = [...container.querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null);
  if (!items.length) { e.preventDefault(); container.focus(); return; }
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && (document.activeElement === first || document.activeElement === container)) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

const isCartOpen = () => dom.drawer.classList.contains('open');
const isModalOpen = () => !dom.modal.hidden;

function openCart() {
  if (isCartOpen()) return;
  state.lastFocus = document.activeElement;
  lockPage(true);
  dom.toasts.replaceChildren();                      // le panier affiche déjà l'information
  dom.overlay.hidden = false;
  dom.drawer.inert = false; dom.drawer.setAttribute('aria-hidden', 'false');
  void dom.drawer.offsetWidth;                       // force le calcul de style pour déclencher la transition
  dom.overlay.classList.add('show'); dom.drawer.classList.add('open');
  dom.cartToggle.setAttribute('aria-expanded', 'true');
  dom.cartClose.focus({ preventScroll: true });
}

/** Ferme le panier ; `restoreFocus: false` quand une autre couche prend le relais. */
function closeCart({ restoreFocus = true } = {}) {
  if (!isCartOpen()) return;
  dom.drawer.classList.remove('open'); dom.overlay.classList.remove('show');
  dom.drawer.inert = true; dom.drawer.setAttribute('aria-hidden', 'true');
  dom.cartToggle.setAttribute('aria-expanded', 'false');
  setTimeout(() => { if (!isCartOpen()) dom.overlay.hidden = true; }, 260);
  if (restoreFocus) { lockPage(false); (state.lastFocus || dom.cartToggle).focus?.({ preventScroll: true }); }
}

/** Affiche le récapitulatif et demande la confirmation avant de finaliser la commande. */
function showConfirmationModal() {
  if (!state.cart.length) { showToast('Votre panier est vide : ajoutez un article avant de commander.', 'alert'); return; }
  const count = cartItemCount();
  const shipping = calculateShipping();
  closeCart({ restoreFocus: false });
  dom.modalContent.innerHTML = `<h2 id="modal-title">Confirmer votre commande</h2>
    <p class="modal-lead">Vérifiez le récapitulatif ci-dessous. Il s'agit d'une simulation : aucun paiement ne sera effectué.</p>
    <ul class="recap">
      <li><span>Articles</span><span>${count}</span></li>
      <li><span>Sous-total</span><span>${formatMoney(calculateSubtotal())}</span></li>
      <li><span>Taxes</span><span>${formatMoney(calculateTax())}</span></li>
      <li><span>Livraison</span><span>${shipping === 0 ? 'Offerte' : formatMoney(shipping)}</span></li>
      <li class="grand"><span>Total</span><span>${formatMoney(calculateTotal())}</span></li>
    </ul>
    <div class="modal-actions">
      <button class="btn btn-ghost" type="button" id="modal-cancel">Retour au panier</button>
      <button class="btn btn-primary" type="button" id="modal-confirm">Confirmer la commande</button>
    </div>`;
  openModal();
}

/** Valide la commande simulée : réinitialise le panier puis affiche la confirmation. */
function confirmOrder() {
  if (state.isOrdering || !state.cart.length) return;
  state.isOrdering = true;
  const count = cartItemCount(), total = calculateTotal();
  clearCart();
  dom.modalContent.innerHTML = `<div class="success-icon"><svg class="icon" aria-hidden="true"><use href="#i-check"/></svg></div>
    <h2 id="modal-title">Commande confirmée</h2>
    <p class="modal-lead">Merci ! Votre commande simulée de ${plural(count, 'article', 'articles')}, d'un montant de ${formatMoney(total)}, a bien été enregistrée. Aucun paiement n'a été effectué.</p>
    <button class="btn btn-primary btn-block" type="button" id="modal-done">Continuer mes achats</button>`;
  state.isOrdering = false;
  dom.modalDialog.focus({ preventScroll: true });
}

function openModal() {
  state.lastFocus = state.lastFocus || dom.cartToggle;
  dom.modal.hidden = false;
  void dom.modal.offsetWidth;
  dom.modal.classList.add('show');
  dom.modalDialog.focus({ preventScroll: true });
}

/** Ferme la modale ; `backToCart` rouvre le panier (annulation) sinon rend le focus à la page. */
function closeModal({ backToCart = false } = {}) {
  if (!isModalOpen()) return;
  dom.modal.classList.remove('show');
  dom.modal.hidden = true;
  if (backToCart && state.cart.length) {
    const origin = state.lastFocus;                  // conserve l'élément d'origine pour la fermeture du panier
    openCart(); state.lastFocus = origin; return;
  }
  lockPage(false);
  dom.cartToggle.focus({ preventScroll: true });
}

/* ==========================================================================
   10. NOTIFICATIONS
   ========================================================================== */
function showToast(message, type = 'check') {
  while (dom.toasts.children.length >= 3) dom.toasts.firstElementChild.remove();
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#i-${type === 'alert' ? 'alert' : 'check'}"/></svg><span>${escapeHtml(message)}</span>`;
  dom.toasts.append(toast);
  setTimeout(() => { toast.classList.add('out'); setTimeout(() => toast.remove(), 160); }, CONFIG.TOAST_DURATION_MS);
}

/** Retour visuel sur le bouton « Ajouter » après un ajout réussi. */
function flashAddButton(btn) {
  const label = btn.querySelector('span');
  clearTimeout(btn._timer);
  btn.classList.add('added'); label.textContent = 'Ajouté';
  btn._timer = setTimeout(() => { btn.classList.remove('added'); label.textContent = 'Ajouter'; }, 1200);
}

/* ==========================================================================
   11. INITIALISATION ET ÉVÉNEMENTS
   ========================================================================== */
function bindEvents() {
  // Catalogue : ajout au panier (délégation d'événements)
  dom.grid.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-add]');
    if (btn && addToCart(Number(btn.dataset.add))) flashAddButton(btn);
  });

  // Filtres de catégorie
  dom.filters.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-category]');
    if (!chip) return;
    state.category = chip.dataset.category;
    dom.filters.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', String(c === chip)));
    applyFilters();
  });

  // Recherche (temporisée pour éviter un rendu à chaque frappe)
  dom.search.addEventListener('input', debounce(() => { state.query = dom.search.value; applyFilters(); }, CONFIG.SEARCH_DEBOUNCE_MS));
  dom.search.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });

  // États (réessayer / réinitialiser)
  dom.stateBox.addEventListener('click', (e) => {
    if (e.target.closest('#retry-load')) loadCatalogue();
    if (e.target.closest('#reset-filters')) resetFilters();
  });

  // Panier : ouverture, fermeture, actions sur les lignes
  dom.cartToggle.addEventListener('click', openCart);
  dom.cartClose.addEventListener('click', () => closeCart());
  dom.overlay.addEventListener('click', () => closeCart());
  dom.checkout.addEventListener('click', showConfirmationModal);
  dom.cartBody.addEventListener('click', (e) => {
    const qty = e.target.closest('[data-qty]');
    const rm = e.target.closest('[data-remove]');
    if (qty) {
      const id = Number(qty.dataset.id), dir = qty.dataset.qty;
      updateQuantity(id, Number(dir));
      // Le rendu recrée les boutons : on replace le focus sur le même contrôle (ou son jumeau si désactivé)
      const target = dom.cartBody.querySelector(`[data-qty="${dir}"][data-id="${id}"]:not(:disabled)`)
        || dom.cartBody.querySelector(`[data-qty][data-id="${id}"]:not(:disabled)`);
      target?.focus();
    } else if (rm) {
      removeFromCart(Number(rm.dataset.remove));
      (dom.cartBody.querySelector('[data-remove]') || dom.cartBody.querySelector('#browse-btn') || dom.cartClose).focus();
    } else if (e.target.closest('#browse-btn')) {
      closeCart();
      $('catalogue').scrollIntoView({ behavior: 'smooth' });
    }
  });

  // Modale
  dom.modal.addEventListener('click', (e) => {
    if (e.target === dom.modal) closeModal({ backToCart: true });          // clic sur l'arrière-plan
    if (e.target.closest('#modal-cancel')) closeModal({ backToCart: true });
    if (e.target.closest('#modal-confirm')) confirmOrder();
    if (e.target.closest('#modal-done')) closeModal();
  });

  // Clavier : Échap ferme la couche du dessus ; Tab reste dans la couche ouverte
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (isModalOpen()) { e.preventDefault(); closeModal({ backToCart: !!dom.modal.querySelector('#modal-confirm') }); }
      else if (isCartOpen()) { e.preventDefault(); closeCart(); }
    }
    if (isModalOpen()) trapFocus(e, dom.modalDialog);
    else if (isCartOpen()) trapFocus(e, dom.drawer);
  });

  // Synchronisation entre onglets
  window.addEventListener('storage', (e) => { if (e.key === CONFIG.STORAGE_KEY) { loadCart(); updateCartDisplay(); } });
}

function init() {
  $('footer-shipping').textContent = `Livraison ${formatMoney(toCents(CONFIG.SHIPPING_FEE))} · offerte dès ${formatMoney(toCents(CONFIG.FREE_SHIPPING_THRESHOLD))} (simulation)`;
  loadCart();
  updateCartDisplay();
  bindEvents();
  loadCatalogue();
}

init();
