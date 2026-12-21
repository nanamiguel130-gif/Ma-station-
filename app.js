// ============================================================
// MA STATION — SUIVI DE SERVICE — APP.JS (version corrigée et fusionnée)
// ============================================================

// ⚠️ REMPLACE PAR TES VALEURS SUPABASE
const SUPABASE_URL = 'https://golrvqweqcudptwdzufk.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_tmdtvlF6Mcd5vPQWiJeMdQ_eeee0-J1';

const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// Appel serveur pour la liste du personnel et l'authentification par PIN.
// Les e-mails des profils ne sont jamais lus directement par le navigateur.
async function callStationPinAuth(payload){
  const response = await fetch(`${SUPABASE_URL}/functions/v1/station-pin-auth`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': SUPABASE_ANON_KEY
    },
    body: JSON.stringify(payload)
  });

  const result = await response.json().catch(() => ({}));
  if(!response.ok){
    throw new Error(result.error || 'Connexion impossible.');
  }
  return result;
}


// ============================================================
// VARIABLES GLOBALES
// ============================================================

let currentUser = null;

let profileInfo = {
  id:'',
  full_name:'',
  phone:'',
  email:'',
  station_name:'',
  station_id:'',
  role:'',
  platform_role:''
};

// Rôle actuellement utilisé pour les tests du propriétaire.
// Ce rôle est uniquement local/sessionnel et ne modifie jamais le rôle réel
// enregistré dans Supabase.
let ownerActiveRole = 'gerant';

let stationOptions = [];

let pompisteState = defaultPompisteState();

let currentEditVersementId = null;
let currentEditDepenseId = null;

let historyCache = [];

// Date de service et quart déterminés pour la session en cours (gèrent le
// quart de nuit à cheval sur minuit — voir determineCurrentQuart / computeShiftDateForQuart)
let currentShiftDate = null;
let currentQuart = null;

let authMode = 'login'; // 'login' | 'signup'

// ============================================================
// UTILITAIRES
// ============================================================

function uid(){
  return Date.now().toString(36) + Math.random().toString(36).substring(2,9);
}

function num(v){
  if(v === null || v === undefined || v === '') return 0;
  if(typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const clean = String(v).replace(/\s/g,'').replace(',', '.').replace(/[^\d.-]/g,'');
  const n = Number(clean);
  return Number.isFinite(n) ? n : 0;
}

function fmt(v){
  return Math.round(num(v)).toLocaleString('fr-FR');
}

function todayDate(){
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth()+1).padStart(2,'0');
  const day = String(d.getDate()).padStart(2,'0');
  return `${y}-${m}-${day}`;
}

function escapeHtml(value){
  return String(value ?? '')
    .replace(/&/g,'&amp;')
    .replace(/</g,'&lt;')
    .replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;')
    .replace(/'/g,'&#039;');
}

// ============================================================
// TYPES DE VERSEMENT
// ============================================================

const VTYPES = [
  { key:'cash', label:'Espèces', ic:'💵' },
  { key:'orange', label:'Orange Money', ic:'🟠' },
  { key:'mtn', label:'MTN Mobile Money', ic:'🟡' },
  { key:'tomcard', label:'Tom Card', ic:'💳' },
  { key:'voucher', label:'Bon / Voucher', ic:'🎟️' },
  { key:'bank', label:'Versement bancaire', ic:'🏦' }
];

// ============================================================
// CONFIGURATION DE STATION (prix + catalogue boutique)
// Partagée par toute la station — définie uniquement par le superviseur.
// Chargée depuis Supabase, jamais éditée directement par pompiste/hôtesse.
// ============================================================

let stationConfig = null;

const GAS_TYPES = ['6kg', '12.5kg', '35kg'];

function gasTypeLabel(type){
  return {
    '6kg': 'Gaz 6 kg (Éco-gaz)',
    '12.5kg': 'Gaz 12,5 kg (Grande bouteille)',
    '35kg': 'Gaz 35 kg (Très grande bouteille)'
  }[type] || type;
}

function defaultStationConfig(){
  return {
    fuel_prices: { super:0, gazole:0, petrole:0 },
    gas_prices: {
      '6kg': { recharge:0, bouteilleVide:0 },
      '12.5kg': { recharge:0, bouteilleVide:0 },
      '35kg': { recharge:0, bouteilleVide:0 }
    },
    boutique_products: [],
    // null = pas encore configuré par le gérant → comportement simple d'origine conservé
    quarts_config: null
  };
}

// ============================================================
// QUARTS DE TRAVAIL (configurables par station)
// ============================================================

function defaultQuartsConfig(mode){
  if(mode === '2'){
    return { quarts: [
      { id:'q1', label:'Quart 1', start:'06:00', end:'18:00' },
      { id:'q2', label:'Quart 2 (nuit)', start:'18:00', end:'06:00' }
    ]};
  }
  return { quarts: [
    { id:'q1', label:'Quart 1', start:'06:00', end:'14:00' },
    { id:'q2', label:'Quart 2', start:'14:00', end:'22:00' },
    { id:'q3', label:'Quart 3 (nuit)', start:'22:00', end:'06:00' }
  ]};
}

function timeToMinutes(hhmm){
  const parts = String(hhmm || '0:0').split(':');
  const h = Number(parts[0]) || 0;
  const m = Number(parts[1]) || 0;
  return h * 60 + m;
}

// Détermine quel quart correspond à l'heure actuelle (gère le quart de nuit
// qui traverse minuit, ex. 22:00 → 06:00).
function determineCurrentQuart(quarts, now){
  if(!Array.isArray(quarts) || !quarts.length) return null;

  const nowMin = now.getHours() * 60 + now.getMinutes();

  for(const q of quarts){
    const start = timeToMinutes(q.start);
    const end = timeToMinutes(q.end);
    if(start === end) continue;

    if(start < end){
      if(nowMin >= start && nowMin < end) return q;
    }else{
      // quart qui traverse minuit
      if(nowMin >= start || nowMin < end) return q;
    }
  }

  return quarts[0];
}

// Renvoie la date (YYYY-MM-DD) à utiliser pour le service en cours. Pour un
// quart de nuit, si on est déjà après minuit, la date reste celle de la
// veille — pour ne jamais couper le service en deux à la reconnexion.
function computeShiftDateForQuart(quart, now){
  if(!quart) return todayDate();

  const start = timeToMinutes(quart.start);
  const end = timeToMinutes(quart.end);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const isOvernight = start > end;

  if(isOvernight && nowMin < end){
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    const y = yesterday.getFullYear();
    const m = String(yesterday.getMonth() + 1).padStart(2, '0');
    const d = String(yesterday.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  return todayDate();
}

async function loadStationConfig(stationName){
  if(!stationName){
    stationConfig = defaultStationConfig();
    return;
  }

  try{
    const { data, error } = await sb.from('station_config').select('*').eq('station_name', stationName).maybeSingle();
    if(error) throw error;

    const def = defaultStationConfig();

    stationConfig = data ? {
      fuel_prices: { ...def.fuel_prices, ...(data.fuel_prices || {}) },
      gas_prices: {
        '6kg': { ...def.gas_prices['6kg'], ...((data.gas_prices || {})['6kg'] || {}) },
        '12.5kg': { ...def.gas_prices['12.5kg'], ...((data.gas_prices || {})['12.5kg'] || {}) },
        '35kg': { ...def.gas_prices['35kg'], ...((data.gas_prices || {})['35kg'] || {}) }
      },
      boutique_products: Array.isArray(data.boutique_products) ? data.boutique_products : [],
      quarts_config: data.quarts_config || null
    } : def;
  }catch(e){
    console.warn('Config station indisponible :', e.message);
    stationConfig = defaultStationConfig();
  }
}

async function persistStationConfig(stationName){
  const station = stationName || profileInfo.station_name;
  if(!station || !stationConfig) return false;

  try{
    const { error } = await sb.from('station_config').upsert({
      station_name: station,
      fuel_prices: stationConfig.fuel_prices,
      gas_prices: stationConfig.gas_prices,
      boutique_products: stationConfig.boutique_products,
      quarts_config: stationConfig.quarts_config,
      updated_at: new Date().toISOString()
    }, { onConflict: 'station_name' });

    if(error) throw error;
    return true;
  }catch(e){
    console.warn('Sauvegarde config station impossible :', e.message);
    return false;
  }
}

// ============================================================
// ÉTAT PAR DÉFAUT DU POMPISTE
// ============================================================

function defaultPompisteState(){
  return {
    status: 'none',
    openedAt: null,
    closedAt: null,
    stationName: '',
    pompisteName: '',
    posteNumber: '',
    ilotNumber: '',
    signature: '',
    quart: '',
    quartLabel: '',
    // Liste dynamique : une station peut avoir plusieurs pistolets par carburant
    // (ex. 2 Super + 2 Gazole + 1 Pétrole). Chaque pompe est une entrée indépendante.
    // Les prix ne sont plus stockés ici : ils viennent de stationConfig (fixés par le superviseur).
    fuels: [
      { id: uid(), type:'super',   opening:'', closing:'' },
      { id: uid(), type:'gazole',  opening:'', closing:'' },
      { id: uid(), type:'petrole', opening:'', closing:'' }
    ],
    gaz: {
      '6kg':    { opening:0, recharge:0, consigne:0 },
      '12.5kg': { opening:0, recharge:0, consigne:0 },
      '35kg':   { opening:0, recharge:0, consigne:0 }
    },
    versements: [],
    depenses: [],
    clientCredits: [],
    notes: ''
  };
}

// ============================================================
// CALCULS
// ============================================================

// Libellé humain d'un type de carburant
function fuelTypeLabel(type){
  return { super:'Super', gazole:'Gazole', petrole:'Pétrole' }[type] || type;
}

// Accepte l'ancien format (objet à clés fixes) et le convertit en liste,
// pour ne pas casser des services déjà enregistrés avant ce changement.
function normalizeFuels(fuels){
  if(Array.isArray(fuels)) return fuels;
  if(fuels && typeof fuels === 'object'){
    return Object.entries(fuels).map(([key, f]) => ({
      id: uid(), type: key, opening: f.opening, closing: f.closing, price: f.price
    }));
  }
  return [];
}

// Migre l'ancienne clé '12kg' vers '12.5kg' pour les services déjà enregistrés
function normalizeGaz(gaz){
  const g = { ...(gaz || {}) };
  if(g['12kg'] && !g['12.5kg']){
    g['12.5kg'] = g['12kg'];
    delete g['12kg'];
  }
  GAS_TYPES.forEach(type => {
    if(!g[type]) g[type] = { opening:0, recharge:0, consigne:0 };
  });
  return g;
}

// Numérote chaque pompe au sein de son type (Super 1, Super 2, Gazole 1...)
function withComputedFuelLabels(fuels){
  const counters = {};
  return (fuels || []).map(f => {
    counters[f.type] = (counters[f.type] || 0) + 1;
    return { ...f, label: fuelTypeLabel(f.type) + ' ' + counters[f.type] };
  });
}

function calculateFuelSale(fuel){
  const opening = num(fuel.opening);
  const closing = num(fuel.closing);
  const price = num(stationConfig?.fuel_prices?.[fuel.type]);
  const qty = Math.max(0, closing - opening);
  return { qty, montant: qty * price };
}

function calculateGazSale(gaz, type){
  const recharge = num(gaz.recharge);
  const consigne = num(gaz.consigne);
  const prices = stationConfig?.gas_prices?.[type] || { recharge:0, bouteilleVide:0 };
  const prixRecharge = num(prices.recharge);
  const prixConsigne = prixRecharge + num(prices.bouteilleVide);
  return { recharge, consigne, montant: recharge * prixRecharge + consigne * prixConsigne };
}

function shiftTotals(d){
  d = d || defaultPompisteState();

  const fuelSales = [];
  let totalCA = 0;

  withComputedFuelLabels(normalizeFuels(d.fuels)).forEach(fuel => {
    const sale = calculateFuelSale(fuel);
    fuelSales.push({ label: fuel.label, qty: sale.qty, montant: sale.montant, type: fuel.type });
    totalCA += sale.montant;
  });

  const gazSales = [];
  Object.entries(normalizeGaz(d.gaz)).forEach(([type, gaz]) => {
    const sale = calculateGazSale(gaz, type);
    gazSales.push({ label: gasTypeLabel(type), recharges: sale.recharge, consignes: sale.consigne, montant: sale.montant });
    totalCA += sale.montant;
  });

  const pay = {};
  VTYPES.forEach(v => { pay[v.key] = 0; });

  (d.versements || []).forEach(v => {
    const key = v.type || 'cash';
    if(pay[key] === undefined) pay[key] = 0;
    pay[key] += num(v.montant);
  });

  const totalRecu = Object.values(pay).reduce((sum, value) => sum + num(value), 0);
  const totalDepenses = (d.depenses || []).reduce((sum, dep) => sum + num(dep.montant), 0);
  const totalCredits = (d.clientCredits || []).reduce((sum, c) => sum + num(c.montant), 0);

  // Écart = reçu + dépenses + ventes à crédit − vendu
  // (une vente à crédit sort du carburant sans mettre d'argent en caisse tout de suite,
  //  elle ne doit donc pas apparaître comme un manquant)
  const ecart = totalRecu + totalDepenses + totalCredits - totalCA;

  return { fuelSales, gazSales, totalCA, totalRecu, totalDepenses, totalCredits, pay, ecart };
}

// ============================================================
// AFFICHAGE DES ESPACES
// ============================================================

function hideAllRoots(){
  ['authScreen','appRoot','supervisorRoot','gerantRoot','boutiqueRoot'].forEach(id => {
    const el = document.getElementById(id);
    if(el) el.classList.add('hidden');
  });
}

// ============================================================
// NAVIGATION POMPISTE
// ============================================================

// Remonte la page en haut — appelé à chaque changement d'écran
// pour éviter d'atterrir au milieu ou en bas de la nouvelle vue.
function scrollToTop(){
  window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
}

function showStage(stage){
  document.querySelectorAll('#appRoot .view').forEach(v => v.classList.remove('active'));
  const target = document.getElementById('view-' + stage);
  if(target) target.classList.add('active');
  scrollToTop();
}

function tab(name){
  document.getElementById('tabServiceBtn').classList.toggle('active', name === 'service');
  document.getElementById('tabHistoryBtn').classList.toggle('active', name === 'history');

  if(name === 'history'){
    loadPompisteHistory();
    showStage('historique');
  }else{
    routePompisteStage();
  }
}

// ============================================================
// AUTHENTIFICATION (formulaire unique)
// ============================================================

async function checkSession(){
  try{
    const { data: { session } } = await sb.auth.getSession();
    if(session && session.user){
      currentUser = session.user;
      await loadCurrentProfile();
      await routeAfterLogin();
    }else{
      showLogin();
    }
  }catch(e){
    console.error('Erreur session :', e);
    showLogin();
  }
}

function showLogin(){
  hideAllRoots();
  const login = document.getElementById('authScreen');
  if(login) login.classList.remove('hidden');
  showAuthStage('welcome');
  scrollToTop();
}

// ============================================================
// CONNEXION PAR QR DE STATION + PIN
// ============================================================

let loginStationName = '';
let loginStaffList = [];
let selectedStaffProfile = null;

function showAuthStage(stage){
  document.querySelectorAll('.auth-stage').forEach(el => el.classList.add('hidden'));

  const map = {
    'welcome': 'authStageWelcome',
    'manual-station': 'authStageManualStation',
    'staff-list': 'authStageStaffList',
    'pin': 'authStagePin',
    'old-login': 'authStageOld'
  };

  const target = document.getElementById(map[stage]);
  if(target) target.classList.remove('hidden');

  scrollToTop();
}

function staffRoleLabel(role){
  const r = String(role || 'pompiste').toLowerCase();
  if(r === 'gerant' || r === 'gérant' || r === 'manager') return 'Gérant';
  if(r === 'superviseur' || r === 'supervisor') return 'Chef de piste';
  if(r === 'boutique' || r === 'hotesse' || r === 'hôtesse') return 'Hôtesse boutique';
  return 'Pompiste';
}

function startStationQrLogin(){
  openQrScanner(async (decodedText) => {
    await loadStaffListForStation(decodedText);
  });
}

async function continueWithManualStation(){
  const val = document.getElementById('manualStationInput')?.value.trim();
  const errBox = document.getElementById('manualStationError');

  if(!val){
    if(errBox){ errBox.textContent = 'Indiquez le nom de la station.'; errBox.classList.remove('hidden'); }
    return;
  }

  if(errBox) errBox.classList.add('hidden');
  await loadStaffListForStation(val);
}

async function loadStaffListForStation(stationName){
  loginStationName = stationName;

  const box = document.getElementById('staffListBox');
  const titleEl = document.getElementById('staffListStationName');
  if(titleEl) titleEl.textContent = stationName;

  showAuthStage('staff-list');
  if(box) box.innerHTML = '<div class="empty">Chargement…</div>';

  try{
    const result = await callStationPinAuth({
      action: 'staff',
      stationName
    });

    loginStaffList = Array.isArray(result.staff) ? result.staff : [];

    if(!loginStaffList.length){
      if(box) box.innerHTML = '<div class="empty">Aucun personnel trouvé pour cette station. Vérifiez le nom ou contactez votre superviseur.</div>';
      return;
    }

    if(box){
      box.innerHTML = loginStaffList.map(p => `
        <div class="list-item" style="cursor:pointer" onclick="selectStaffForPin('${p.id}')">
          <span class="ic">👤</span>
          <div class="info">
            <div class="t">${escapeHtml(p.full_name || 'Sans nom')}</div>
            <div class="s">${staffRoleLabel(p.role)}</div>
          </div>
        </div>
      `).join('');
    }
  }catch(e){
    console.error('Chargement personnel PIN :', e);
    if(box) box.innerHTML = '<div class="empty">Erreur : ' + escapeHtml(e.message || 'Chargement impossible.') + '</div>';
  }
}


function selectStaffForPin(profileId){
  selectedStaffProfile = loginStaffList.find(p => p.id === profileId);
  if(!selectedStaffProfile) return;

  document.getElementById('pinStaffName').textContent = selectedStaffProfile.full_name || 'Sans nom';
  document.getElementById('pinStaffRole').textContent = staffRoleLabel(selectedStaffProfile.role);
  document.getElementById('pinAvatar').textContent = (selectedStaffProfile.full_name || '?').trim().charAt(0).toUpperCase();
  document.getElementById('pinInput').value = '';
  setPinError(null);

  showAuthStage('pin');
  document.getElementById('pinInput').focus();
}

function setPinError(msg){
  const el = document.getElementById('pinError');
  if(!el) return;
  if(!msg){ el.classList.add('hidden'); el.textContent = ''; }
  else{ el.textContent = msg; el.classList.remove('hidden'); }
}

// Le PIN sert de mot de passe Supabase, jamais stocké en clair ailleurs.
function derivePinPassword(pin){
  return 'MSP-' + pin;
}

async function changeMyPin(){
  const confirmed = confirm(
    "Vous allez définir/changer votre code PIN de connexion.\n\n" +
    "⚠️ Cela remplace votre mot de passe actuel — si vous vous connectez normalement par email et mot de passe (Mode manuel), cet ancien mot de passe cessera de fonctionner.\n\n" +
    "Continuer ?"
  );
  if(!confirmed) return;

  const pin = prompt('Choisissez votre nouveau code PIN (4 chiffres) :');
  if(!pin) return;

  if(!/^\d{4}$/.test(pin.trim())){
    alert('Le code PIN doit contenir exactement 4 chiffres.');
    return;
  }

  const pinConfirm = prompt('Retapez le même code PIN pour confirmer :');
  if(pinConfirm !== pin.trim()){
    alert('Les deux codes ne correspondent pas. Rien n\'a été changé.');
    return;
  }

  try{
    const { error } = await sb.auth.updateUser({ password: derivePinPassword(pin.trim()) });
    if(error) throw error;
    alert('✓ PIN enregistré. Vous pourrez désormais vous connecter en scannant le QR de la station puis en saisissant ce PIN.');
  }catch(e){
    alert('Erreur : ' + e.message);
  }
}

async function submitPinLogin(){
  const pin = document.getElementById('pinInput')?.value.trim() || '';

  if(!/^\d{4}$/.test(pin)){
    setPinError('Entrez les 4 chiffres du code PIN.');
    return;
  }

  if(!selectedStaffProfile){
    setPinError('Sélectionnez à nouveau votre nom.');
    return;
  }

  setPinError(null);

  try{
    const result = await callStationPinAuth({
      action: 'login',
      profileId: selectedStaffProfile.id,
      stationName: loginStationName,
      pin
    });

    if(!result.access_token || !result.refresh_token){
      throw new Error('La réponse du serveur de connexion est incomplète.');
    }

    const { data, error } = await sb.auth.setSession({
      access_token: result.access_token,
      refresh_token: result.refresh_token
    });

    if(error) throw error;
    if(!data?.user) throw new Error('Session utilisateur non créée.');

    currentUser = data.user;
    await loadCurrentProfile();
    await routeAfterLogin();
  }catch(e){
    console.error('PIN login error:', e);
    setPinError(e.message || 'Code PIN incorrect.');
  }
}


function setAuthError(msg){
  const el = document.getElementById('authError');
  if(!el) return;
  if(!msg){
    el.classList.add('hidden');
    el.textContent = '';
  }else{
    el.textContent = msg;
    el.classList.remove('hidden');
  }
}

function toggleAuth(){
  authMode = authMode === 'login' ? 'signup' : 'login';
  setAuthError(null);

  const nameWrap = document.getElementById('nameWrap');
  const roleWrap = document.getElementById('roleWrap');
  const title = document.getElementById('authTitle');
  const sub = document.getElementById('authSub');
  const btn = document.getElementById('authBtn');
  const switchText = document.getElementById('switchText');
  const switchLink = document.getElementById('switchLink');

  if(authMode === 'signup'){
    nameWrap.classList.remove('hidden');
    roleWrap.classList.remove('hidden');
    title.textContent = 'Créer un compte';
    sub.textContent = 'Renseignez vos informations pour commencer';
    btn.textContent = 'Créer mon compte';
    switchText.textContent = 'Déjà un compte ?';
    switchLink.textContent = 'Se connecter';
  }else{
    nameWrap.classList.add('hidden');
    roleWrap.classList.add('hidden');
    title.textContent = 'Bienvenue 👋';
    sub.textContent = 'Connectez-vous pour accéder à votre service';
    btn.textContent = 'Se connecter';
    switchText.textContent = 'Pas encore de compte ?';
    switchLink.textContent = 'Créer un compte';
  }

  scrollToTop();
}

async function authSubmit(){
  if(authMode === 'signup'){
    await registerUser();
  }else{
    await loginUser();
  }
}

async function loginUser(){
  const email = document.getElementById('authEmail')?.value.trim();
  const password = document.getElementById('authPassword')?.value;

  if(!email || !password){
    setAuthError('Veuillez renseigner votre e-mail et votre mot de passe.');
    return;
  }

  try{
    setAuthError(null);
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if(error) throw error;

    currentUser = data.user;
    await loadCurrentProfile();
    await routeAfterLogin();
  }catch(e){
    console.error(e);
    setAuthError('Erreur : ' + e.message);
  }
}

async function registerUser(){
  const email = document.getElementById('authEmail')?.value.trim();
  const password = document.getElementById('authPassword')?.value;
  const fullName = document.getElementById('authName')?.value.trim();
  const role = document.getElementById('authRole')?.value || 'pompiste';

  if(!email || !password || !fullName){
    setAuthError('Tous les champs sont obligatoires.');
    return;
  }

  if(password.length < 6){
    setAuthError('Le mot de passe doit contenir au moins 6 caractères.');
    return;
  }

  try{
    setAuthError(null);

    const { data, error } = await sb.auth.signUp({
      email, password,
      options:{ data:{ full_name: fullName, role } }
    });

    if(error) throw error;

    if(data.user){
      await sb.from('profiles').upsert({ id: data.user.id, full_name: fullName, email, role });
    }

    if(data.session){
      currentUser = data.user;
      await loadCurrentProfile();
      await routeAfterLogin();
    }else{
      setAuthError(null);
      const sub = document.getElementById('authSub');
      sub.textContent = 'Compte créé. Vérifiez vos e-mails puis connectez-vous.';
      toggleAuth();
    }
  }catch(e){
    console.error(e);
    setAuthError('Erreur : ' + e.message);
  }
}

// Déconnexion accessible à tout moment pendant le service — ne clôture jamais
// le service en cours, juste la session. Les données sont déjà sauvegardées
// au fil de l'eau (versements, dépenses, crédits, index).
async function logoutFromService(){
  if(pompisteState.status === 'open'){
    if(!confirm("Vous êtes déconnecté(e), mais votre service reste ouvert et sauvegardé — vous le retrouverez tel quel à votre prochaine connexion.\n\nContinuer ?")) return;
  }
  await logoutUser();
}

async function logoutUser(){
  try{
    await sb.auth.signOut();
  }catch(e){
    console.warn('Erreur déconnexion :', e.message);
  }

  currentUser = null;
  profileInfo = { id:'', full_name:'', phone:'', email:'', station_name:'', role:'' };
  pompisteState = defaultPompisteState();
  bouState = defaultBoutiqueState();

  showLogin();
}

async function loadCurrentProfile(){
  if(!currentUser) return;

  try{
    const { data, error } = await sb
      .from('profiles')
      .select('*')
      .eq('id', currentUser.id)
      .maybeSingle();

    if(error) throw error;

    profileInfo = {
      id: currentUser.id,
      full_name: data?.full_name || currentUser.user_metadata?.full_name || '',
      phone: data?.phone || '',
      email: data?.email || currentUser.email || '',
      station_name: data?.station_name || '',
      station_id: data?.station_id || '',
      role: data?.role || currentUser.user_metadata?.role || 'pompiste',
      platform_role: data?.platform_role || ''
    };

    // Le propriétaire conserve toujours son identité propriétaire.
    // Le rôle de test est séparé du rôle réel.
    if(profileInfo.platform_role === 'owner'){
      const savedRole = sessionStorage.getItem(
        'maStationOwnerActiveRole_' + currentUser.id
      );

      ownerActiveRole = savedRole || 'gerant';
    }

  }catch(e){
    console.warn('Profil indisponible :', e.message);

    profileInfo.id = currentUser.id;
    profileInfo.email = currentUser.email || '';
    profileInfo.platform_role = '';

  }
    }

// ============================================================
// MODE TEST PROPRIÉTAIRE
// ============================================================

function isOwnerAccount(){
  return String(profileInfo?.platform_role || '').toLowerCase() === 'owner';
}

function renderOwnerRoleSwitcher(){

  if(!isOwnerAccount()) return;

  let box = document.getElementById('ownerRoleTester');

  if(!box){
    box = document.createElement('div');
    box.id = 'ownerRoleTester';

    box.style.cssText = `
      position:fixed;
      top:12px;
      right:12px;
      z-index:99999;
      background:#ffffff;
      border:1px solid #d7dce2;
      border-radius:12px;
      padding:8px;
      box-shadow:0 4px 18px rgba(0,0,0,.15);
      display:flex;
      align-items:center;
      gap:6px;
      font-family:Arial,sans-serif;
    `;

    box.innerHTML = `
      <span style="font-size:12px;font-weight:700;white-space:nowrap;color:#1769e0">OWNER · ACCÈS GLOBAL</span>

      <select id="ownerRoleSelect"
        style="
          border:1px solid #ccc;
          border-radius:8px;
          padding:7px 8px;
          font-size:12px;
          background:#fff;
        ">
        <option value="gerant">Gérant</option>
        <option value="superviseur">Chef de piste / Superviseur</option>
        <option value="boutique">Chef boutique / Hôtesse</option>
        <option value="pompiste">Pompiste</option>
      </select>

      <button id="ownerRoleApply"
        style="
          border:0;
          border-radius:8px;
          padding:7px 9px;
          font-size:12px;
          font-weight:700;
          cursor:pointer;
        ">
        Tester
      </button>
    `;

    document.body.appendChild(box);

    document.getElementById('ownerRoleApply').onclick = async () => {

      const select = document.getElementById('ownerRoleSelect');
      if(!select) return;

      ownerActiveRole = select.value;

      sessionStorage.setItem(
        'maStationOwnerActiveRole_' + currentUser.id,
        ownerActiveRole
      );

      await routeAfterLogin();
    };
  }

  const select = document.getElementById('ownerRoleSelect');

  if(select){
    select.value = ownerActiveRole || 'gerant';
  }
}

async function routeAfterLogin(){

  // ==========================================================
  // PROPRIÉTAIRE
  // ==========================================================
  // Le propriétaire peut tester les différents espaces de
  // l'application sans que son rôle réel soit modifié.
  if(String(profileInfo.platform_role || '').toLowerCase() === 'owner'){

    renderOwnerRoleSwitcher();

    const role = String(ownerActiveRole || 'gerant').toLowerCase();

    if(role === 'gerant' || role === 'gérant' || role === 'manager'){
      if(typeof initGerant === 'function') await initGerant();
      return;
    }

    if(role === 'superviseur' || role === 'supervisor' || role === 'chef_piste'){
      if(typeof initSupervisor === 'function') await initSupervisor();
      return;
    }

    if(role === 'boutique' || role === 'hotesse' || role === 'hôtesse' || role === 'chef_boutique'){
      if(typeof initBoutique === 'function') await initBoutique();
      return;
    }

    if(role === 'pompiste'){
      await initPompiste();
      return;
    }

    // Sécurité : si un rôle inconnu est sélectionné,
    // retour au Gérant.
    ownerActiveRole = 'gerant';
    await initGerant();
    return;
  }

  // ==========================================================
  // UTILISATEURS NORMAUX
  // ==========================================================
  const role = String(profileInfo.role || 'pompiste').toLowerCase();

  if(role === 'gerant' || role === 'gérant' || role === 'manager'){
    if(typeof initGerant === 'function') await initGerant();
    return;
  }

  if(role === 'superviseur' || role === 'supervisor'){
    if(typeof initSupervisor === 'function') await initSupervisor();
    return;
  }

  if(role === 'boutique' || role === 'hotesse' || role === 'hôtesse'){
    if(typeof initBoutique === 'function') await initBoutique();
    return;
  }

  await initPompiste();
}
// ============================================================
// INITIALISATION POMPISTE
// ============================================================

async function initPompiste(){
  hideAllRoots();
  const root = document.getElementById('appRoot');
  if(root) root.classList.remove('hidden');

  await loadStationOptions();
  await loadTodayPompisteShift();
  updatePompisteHeader();
}

async function loadStationOptions(){
  try{
    const { data, error } = await sb.from('profiles').select('station_name').not('station_name','is',null);
    if(error) throw error;

    stationOptions = [...new Set((data || []).map(r => r.station_name).filter(Boolean))];

    if(profileInfo.station_name && !stationOptions.includes(profileInfo.station_name)){
      stationOptions.push(profileInfo.station_name);
    }
  }catch(e){
    console.warn('Stations indisponibles :', e.message);
    stationOptions = profileInfo.station_name ? [profileInfo.station_name] : [];
  }
}

async function loadTodayPompisteShift(){
  if(!currentUser) return;

  // Les prix ET les quarts sont fixés par le superviseur/gérant pour la station —
  // il faut les connaître AVANT de savoir quelle date de service interroger.
  await loadStationConfig(profileInfo.station_name);

  const quarts = stationConfig?.quarts_config?.quarts;
  currentQuart = quarts ? determineCurrentQuart(quarts, new Date()) : null;
  currentShiftDate = currentQuart ? computeShiftDateForQuart(currentQuart, new Date()) : todayDate();

  try{
    const { data, error } = await sb.from('shifts').select('data').eq('user_id', currentUser.id).eq('shift_date', currentShiftDate).maybeSingle();
    if(error) throw error;

    if(data && data.data && data.data.status){
      pompisteState = mergePompisteState(defaultPompisteState(), data.data);
    }else{
      pompisteState = defaultPompisteState();
      if(currentQuart){
        pompisteState.quart = currentQuart.id;
        pompisteState.quartLabel = currentQuart.label;
      }
    }
  }catch(e){
    console.warn('Chargement service impossible :', e.message);
    pompisteState = defaultPompisteState();
  }

  // Si le service déjà ouvert appartient à une autre station que celle du profil
  // (cas rare), on recharge la config pour cette station-là spécifiquement.
  if(pompisteState.stationName && pompisteState.stationName !== profileInfo.station_name){
    await loadStationConfig(pompisteState.stationName);
  }

  routePompisteStage();
}

function mergePompisteState(base, saved){
  const result = { ...base, ...saved };
  result.fuels = saved.fuels !== undefined ? normalizeFuels(saved.fuels) : base.fuels;
  result.gaz = normalizeGaz({ ...base.gaz, ...(saved.gaz || {}) });
  result.versements = Array.isArray(saved.versements) ? saved.versements : [];
  result.depenses = Array.isArray(saved.depenses) ? saved.depenses : [];
  result.clientCredits = Array.isArray(saved.clientCredits) ? saved.clientCredits : [];
  return result;
}

async function reportIncident(){
  const type = document.getElementById('incidentType').value;
  const gravite = document.getElementById('incidentGravite').value;
  const description = document.getElementById('incidentDescription').value.trim();
  const msg = document.getElementById('incidentMsg');

  if(!description){ alert('Décrivez brièvement l\'incident.'); return; }

  try{
    const { error } = await sb.from('incidents').insert({
      station_name: profileInfo.station_name,
      reported_by: profileInfo.full_name || 'Pompiste',
      pompiste_name: pompisteState.pompisteName || profileInfo.full_name || '',
      type, description, gravite, statut: 'ouvert'
    });
    if(error) throw error;

    if(msg){ msg.textContent = '✓ Incident signalé.'; msg.style.color = 'var(--good)'; }
    document.getElementById('incidentDescription').value = '';
  }catch(e){
    if(msg){ msg.textContent = "Échec de l'enregistrement : " + e.message; msg.style.color = 'var(--bad)'; }
  }
}

async function persistPompiste(){
  if(!currentUser) return false;

  try{
    const { error } = await sb.from('shifts').upsert({
      user_id: currentUser.id,
      shift_date: currentShiftDate || todayDate(),
      data: pompisteState,
      updated_at: new Date().toISOString()
    }, { onConflict: 'user_id,shift_date' });

    if(error) throw error;
    return true;
  }catch(e){
    console.error('Sauvegarde service :', e.message);
    window._lastShiftError = e.message;
    return false;
  }
}

function routePompisteStage(){
  updatePompisteHeader();

  if(pompisteState.status === 'none'){
    renderPompisteOuverture();
    showStage('ouverture');
  }else if(pompisteState.status === 'open'){
    renderPompisteService();
    showStage('service');
  }else if(pompisteState.status === 'closed' || pompisteState.status === 'validated'){
    computeAndShowSituation(true);
  }
}

function updatePompisteHeader(){
  const station = pompisteState.stationName || profileInfo.station_name || 'Ma Station';
  const name = pompisteState.pompisteName || profileInfo.full_name || 'Pompiste';

  const statusDot = document.getElementById('statusDot');
  const statusText = document.getElementById('statusText');

  if(statusDot && statusText){
    statusDot.className = 'dot ' + (pompisteState.status === 'open' ? 'open' : (pompisteState.status === 'closed' || pompisteState.status === 'validated') ? 'closed' : '');
    statusText.textContent =
      pompisteState.status === 'open' ? 'Poste ouvert' :
      pompisteState.status === 'validated' ? 'Service validé' :
      pompisteState.status === 'closed' ? 'Poste clôturé' :
      'Poste non ouvert';
  }

  const stationEl = document.getElementById('stationName');
  if(stationEl) stationEl.textContent = station;

  const userEl = document.getElementById('userName');
  if(userEl) userEl.textContent = name;
}

// ============================================================
// OUVERTURE DU SERVICE
// ============================================================

function renderPompisteOuverture(){
  const quartLine = document.getElementById('detectedQuartLine');
  const quartText = document.getElementById('detectedQuartText');

  if(currentQuart && quartLine && quartText){
    quartText.textContent = currentQuart.label + ' (' + currentQuart.start + ' – ' + currentQuart.end + ')';
    quartLine.classList.remove('hidden');
  }else if(quartLine){
    quartLine.classList.add('hidden');
  }

  const stationSelect = document.getElementById('infoStation');
  const newStation = document.getElementById('infoStationNew');

  if(stationSelect){
    stationSelect.innerHTML =
      '<option value="">— Choisir une station —</option>' +
      stationOptions.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('') +
      '<option value="__new__">➕ Nouvelle station...</option>';

    const current = pompisteState.stationName || profileInfo.station_name || '';

    if(current && stationOptions.includes(current)){
      stationSelect.value = current;
      if(newStation) newStation.classList.add('hidden');
    }else if(current){
      stationSelect.value = '__new__';
      if(newStation){
        newStation.value = current;
        newStation.classList.remove('hidden');
      }
    }

    stationSelect.onchange = function(){
      if(this.value === '__new__'){
        if(newStation){
          newStation.classList.remove('hidden');
          newStation.value = '';
          newStation.focus();
        }
        pompisteState.stationName = '';
      }else{
        if(newStation) newStation.classList.add('hidden');
        pompisteState.stationName = this.value;
      }
    };
  }

  if(newStation){
    newStation.oninput = e => pompisteState.stationName = e.target.value;
  }

  const nameInput = document.getElementById('infoPompiste');
  if(nameInput){
    nameInput.value = pompisteState.pompisteName || profileInfo.full_name || '';
    nameInput.oninput = e => pompisteState.pompisteName = e.target.value;
  }

  const poste = document.getElementById('infoPoste');
  if(poste){
    poste.value = pompisteState.posteNumber || '';
    poste.oninput = e => pompisteState.posteNumber = e.target.value;
  }

  const ilot = document.getElementById('infoIlot');
  if(ilot){
    ilot.value = pompisteState.ilotNumber || '';
    ilot.oninput = e => pompisteState.ilotNumber = e.target.value;
  }
}

async function openPompisteShift(){
  const station = String(pompisteState.stationName || '').trim();
  const name = String(pompisteState.pompisteName || profileInfo.full_name || '').trim();
  const msg = document.getElementById('openStatusMsg');

  if(!station){
    if(msg){ msg.textContent = 'Veuillez choisir ou saisir le nom de la station.'; msg.style.color = 'var(--bad)'; }
    return;
  }

  if(!name){
    if(msg){ msg.textContent = 'Veuillez indiquer le nom du pompiste.'; msg.style.color = 'var(--bad)'; }
    return;
  }

  pompisteState.stationName = station;
  pompisteState.pompisteName = name;
  pompisteState.status = 'open';
  pompisteState.openedAt = new Date().toISOString();

  // Recharge les prix pour la station retenue (peut différer de celle du profil)
  await loadStationConfig(station);

  try{
    await sb.from('profiles').upsert({
      id: currentUser.id, full_name: name, email: profileInfo.email,
      phone: profileInfo.phone, station_name: station, role: 'pompiste'
    });
  }catch(e){
    console.warn('Profil non synchronisé :', e.message);
  }

  const ok = await persistPompiste();

  if(ok){
    if(msg) msg.textContent = '';
    routePompisteStage();
  }else{
    pompisteState.status = 'none';
    if(msg){ msg.textContent = "Échec de l'enregistrement : " + (window._lastShiftError || 'vérifiez votre connexion.'); msg.style.color = 'var(--bad)'; }
  }
}

// ============================================================
// SERVICE EN COURS
// ============================================================

function renderPompisteService(){
  renderFuelFields();
  renderGazFields();
  renderVersements();
  renderDepenses();
  renderClientCredits();
  updateServiceSummary();

  const typeSelect = document.getElementById('versementType');
  if(typeSelect){
    typeSelect.onchange = updateVersementFormForType;
    updateVersementFormForType();
  }
}

// ---------- Carburants (généré dynamiquement) ----------

function renderFuelFields(){
  const box = document.getElementById('pumps');
  if(!box) return;

  const labeled = withComputedFuelLabels(pompisteState.fuels);

  box.innerHTML = labeled.map(fuel => `
    <div class="fuel">
      <div class="fuel-head">
        <span class="fuel-dot" style="background:var(--${fuel.type})"></span>
        ${escapeHtml(fuel.label)}
        <button class="del" style="margin-left:auto" onclick="removeFuelPump('${fuel.id}')" title="Retirer cette pompe">✕</button>
      </div>
      <div class="pump">
        <div><label>Index ouverture</label><input class="input" inputmode="decimal" id="fuel_${fuel.id}_opening" value="${fuel.opening ?? ''}"></div>
        <div><label>Index clôture</label><input class="input" inputmode="decimal" id="fuel_${fuel.id}_closing" value="${fuel.closing ?? ''}"></div>
      </div>
    </div>
  `).join('') + `
    <div class="btnrow" style="margin-top:4px">
      <button class="btn secondary" onclick="addFuelPump('super')">+ Pompe Super</button>
      <button class="btn secondary" onclick="addFuelPump('gazole')">+ Pompe Gazole</button>
    </div>
    <button class="btn secondary big-action" onclick="addFuelPump('petrole')">+ Pompe Pétrole</button>
  `;

  pompisteState.fuels.forEach(fuel => {
    const opening = document.getElementById('fuel_' + fuel.id + '_opening');
    const closing = document.getElementById('fuel_' + fuel.id + '_closing');

    if(opening) opening.oninput = e => { fuel.opening = e.target.value; updateServiceSummary(); };
    if(closing) closing.oninput = e => { fuel.closing = e.target.value; updateServiceSummary(); };

    // Sauvegarde dès qu'on quitte le champ, pour ne rien perdre en cas de fermeture de l'app
    if(opening) opening.onchange = () => persistPompiste();
    if(closing) closing.onchange = () => persistPompiste();
  });
}

async function addFuelPump(type){
  pompisteState.fuels.push({ id: uid(), type, opening:'', closing:'' });
  renderFuelFields();
  updateServiceSummary();
  await persistPompiste();
}

async function removeFuelPump(id){
  if(!confirm('Retirer cette pompe du service du jour ?')) return;
  pompisteState.fuels = pompisteState.fuels.filter(f => f.id !== id);
  renderFuelFields();
  updateServiceSummary();
  await persistPompiste();
}

// ---------- Gaz (généré dynamiquement) ----------

function renderGazFields(){
  const box = document.getElementById('gazBox');
  if(!box) return;

  pompisteState.gaz = normalizeGaz(pompisteState.gaz);

  box.innerHTML = GAS_TYPES.map(type => {
    const gaz = pompisteState.gaz[type];
    return `
    <div class="fuel">
      <div class="fuel-head">🔥 ${escapeHtml(gasTypeLabel(type))}</div>
      <div class="pump">
        <div><label>Stock ouverture</label><input class="input" inputmode="decimal" id="gaz_${type}_opening" value="${gaz.opening ?? 0}"></div>
        <div><label>Recharges vendues</label><input class="input" inputmode="decimal" id="gaz_${type}_recharge" value="${gaz.recharge ?? 0}"></div>
        <div><label>Consignes vendues</label><input class="input" inputmode="decimal" id="gaz_${type}_consigne" value="${gaz.consigne ?? 0}"></div>
      </div>
    </div>
  `;
  }).join('');

  GAS_TYPES.forEach(type => {
    const gaz = pompisteState.gaz[type];
    const opening = document.getElementById('gaz_' + type + '_opening');
    const recharge = document.getElementById('gaz_' + type + '_recharge');
    const consigne = document.getElementById('gaz_' + type + '_consigne');

    if(opening) opening.oninput = e => gaz.opening = num(e.target.value);
    if(recharge) recharge.oninput = e => { gaz.recharge = num(e.target.value); updateServiceSummary(); };
    if(consigne) consigne.oninput = e => { gaz.consigne = num(e.target.value); updateServiceSummary(); };

    if(opening) opening.onchange = () => persistPompiste();
    if(recharge) recharge.onchange = () => persistPompiste();
    if(consigne) consigne.onchange = () => persistPompiste();
  });
}

function updateServiceSummary(){
  const t = shiftTotals(pompisteState);

  const el = document.getElementById('serviceTotalCA');
  if(el) el.textContent = fmt(t.totalCA) + ' F';

  const recu = document.getElementById('serviceTotalRecu');
  if(recu) recu.textContent = fmt(t.totalRecu) + ' F';

  const ecart = document.getElementById('serviceEcart');
  if(ecart) ecart.textContent = (t.ecart > 0 ? '+' : '') + fmt(t.ecart) + ' F';
}

// ---------- Versements ----------

function renderVersements(){
  const box = document.getElementById('versementsList');
  if(!box) return;

  if(!pompisteState.versements.length){
    box.innerHTML = '<div class="empty">Aucun versement enregistré</div>';
  }else{
    box.innerHTML = pompisteState.versements.map(v => {
      const type = VTYPES.find(x => x.key === v.type);
      let sub = v.time || '';
      if(v.reference) sub += ' · Réf. ' + escapeHtml(v.reference);

      return `
        <div class="list-item">
          <span class="ic">${type ? type.ic : '💰'}</span>
          <div class="info">
            <div class="t">${escapeHtml(type ? type.label : v.type)}</div>
            <div class="s">${sub}</div>
          </div>
          <span class="amt">+${fmt(v.montant)} F</span>
          <button class="del" onclick="editVersement('${v.id}')" style="color:var(--amber)">✎</button>
          <button class="del" onclick="removeVersement('${v.id}')">✕</button>
        </div>
      `;
    }).join('');
  }

  const count = document.getElementById('versementCount');
  if(count) count.textContent = pompisteState.versements.length ? `(${pompisteState.versements.length})` : '';
}

function renderVersementsReadOnly(list){
  if(!Array.isArray(list) || !list.length){
    return '<div class="empty">Aucun versement enregistré</div>';
  }

  return list.map(v => {
    const type = VTYPES.find(x => x.key === v.type);
    const label = type ? `${type.ic} ${type.label}` : v.type;

    let sub = v.time || '';
    if(v.reference) sub += ' · Réf. ' + escapeHtml(v.reference);

    return `
      <div class="list-item">
        <span class="ic">${type ? type.ic : '💰'}</span>
        <div class="info">
          <div class="t">${escapeHtml(label)}</div>
          <div class="s">${sub}</div>
        </div>
        <span class="amt">+${fmt(v.montant)} F</span>
      </div>
    `;
  }).join('');
}

async function addVersement(){
  const type = document.getElementById('versementType')?.value || 'cash';
  const montant = num(document.getElementById('versementMontant')?.value);
  const reference = document.getElementById('versementReference')?.value.trim() || '';

  if(montant <= 0){ alert('Veuillez indiquer un montant valide.'); return; }
  if(type === 'voucher' && !reference){ alert('Indiquez ou scannez le numéro du bon.'); return; }

  const time = new Date().toLocaleTimeString('fr-FR', { hour:'2-digit', minute:'2-digit' });

  if(currentEditVersementId){
    const v = pompisteState.versements.find(x => x.id === currentEditVersementId);
    if(v){ v.type = type; v.montant = montant; v.reference = reference; }
    currentEditVersementId = null;
  }else{
    pompisteState.versements.push({ id: uid(), type, montant, reference, time });
  }

  clearVersementForm();
  renderVersements();
  updateServiceSummary();
  await persistPompiste();
}

function clearVersementForm(){
  ['versementMontant','versementReference'].forEach(id => {
    const el = document.getElementById(id);
    if(el) el.value = '';
  });

  const btn = document.getElementById('addVersementBtn');
  if(btn) btn.textContent = '+ Ajouter le versement';

  clearVoucherButtonSelection();
  updateVersementFormForType();
}

// ---------- Bascule du formulaire selon le moyen de paiement ----------
// Pour "Bon / Voucher" : montant limité à 3 valeurs fixes + numéro de bon obligatoire (scannable)

function updateVersementFormForType(){
  const type = document.getElementById('versementType')?.value || 'cash';
  const isVoucher = type === 'voucher';

  const montantField = document.getElementById('versementMontantField');
  const voucherAmounts = document.getElementById('versementVoucherAmounts');
  const refLabel = document.getElementById('versementReferenceLabel');
  const refInput = document.getElementById('versementReference');
  const scanBtn = document.getElementById('scanVoucherBtn');

  if(montantField) montantField.classList.toggle('hidden', isVoucher);
  if(voucherAmounts) voucherAmounts.classList.toggle('hidden', !isVoucher);
  if(scanBtn) scanBtn.classList.toggle('hidden', !isVoucher);

  if(refLabel) refLabel.textContent = isVoucher ? 'Numéro du bon' : 'Référence (facultatif)';
  if(refInput) refInput.placeholder = isVoucher ? 'Scannez ou saisissez le numéro' : 'Facultatif';

  if(!isVoucher){
    clearVoucherButtonSelection();
  }
}

function clearVoucherButtonSelection(){
  ['voucherBtn5000','voucherBtn10000','voucherBtn15000'].forEach(id => {
    const el = document.getElementById(id);
    if(el) el.classList.remove('active');
  });
}

function selectVoucherAmount(amount){
  const montant = document.getElementById('versementMontant');
  if(montant) montant.value = amount;

  clearVoucherButtonSelection();
  const btn = document.getElementById('voucherBtn' + amount);
  if(btn) btn.classList.add('active');
}

// ---------- Scanner QR (numéro du bon) ----------

let qrScannerInstance = null;
let qrScannerCallback = null;

// onDecoded : fonction appelée avec le texte scanné. Si absente, remplit le champ
// "Numéro du bon" (comportement historique, utilisé par le versement Bon/Voucher).
function openQrScanner(onDecoded){
  qrScannerCallback = onDecoded || function(decodedText){
    const ref = document.getElementById('versementReference');
    if(ref) ref.value = decodedText;
  };

  const overlay = document.getElementById('qrScannerOverlay');
  const errorBox = document.getElementById('qrScannerError');
  if(errorBox){ errorBox.classList.add('hidden'); errorBox.textContent = ''; }
  if(overlay) overlay.classList.remove('hidden');

  if(typeof Html5Qrcode === 'undefined'){
    if(errorBox){ errorBox.textContent = "Le scanner n'a pas pu se charger. Vérifiez votre connexion internet."; errorBox.classList.remove('hidden'); }
    return;
  }

  qrScannerInstance = new Html5Qrcode('qrReaderBox');

  qrScannerInstance.start(
    { facingMode: 'environment' },
    { fps: 10, qrbox: 220 },
    (decodedText) => {
      const cb = qrScannerCallback;
      closeQrScanner();
      if(cb) cb(decodedText.trim());
    },
    () => { /* frames sans QR détecté : on ignore, c'est normal */ }
  ).catch(err => {
    if(errorBox){
      errorBox.textContent = "Impossible d'accéder à la caméra. Autorisez l'accès caméra dans les réglages du navigateur puis réessayez.";
      errorBox.classList.remove('hidden');
    }
    console.warn('Scanner QR :', err);
  });
}

function closeQrScanner(){
  const overlay = document.getElementById('qrScannerOverlay');
  if(overlay) overlay.classList.add('hidden');

  if(qrScannerInstance){
    qrScannerInstance.stop()
      .then(() => qrScannerInstance.clear())
      .catch(() => {});
    qrScannerInstance = null;
  }
}

function editVersement(id){
  const v = pompisteState.versements.find(x => x.id === id);
  if(!v) return;

  currentEditVersementId = id;

  const type = document.getElementById('versementType');
  const montant = document.getElementById('versementMontant');
  const reference = document.getElementById('versementReference');

  if(type) type.value = v.type;
  if(montant) montant.value = v.montant;
  if(reference) reference.value = v.reference || '';

  updateVersementFormForType();
  if(v.type === 'voucher' && [5000,10000,15000].includes(num(v.montant))){
    const btn = document.getElementById('voucherBtn' + num(v.montant));
    if(btn) btn.classList.add('active');
  }

  const btn = document.getElementById('addVersementBtn');
  if(btn) btn.textContent = '✓ Enregistrer la modification';
}

async function removeVersement(id){
  if(!confirm('Supprimer ce versement ?')) return;

  pompisteState.versements = pompisteState.versements.filter(v => v.id !== id);
  renderVersements();
  updateServiceSummary();
  await persistPompiste();
}

// ---------- Dépenses ----------

function renderDepenses(){
  const box = document.getElementById('depensesList');
  if(!box) return;

  box.innerHTML = (pompisteState.depenses || []).map(dep => `
    <div class="list-item">
      <span class="ic">💸</span>
      <div class="info">
        <div class="t">${escapeHtml(dep.motif)}</div>
        <div class="s">${escapeHtml(dep.time || '')}</div>
      </div>
      <span class="amt">-${fmt(dep.montant)} F</span>
      <button class="del" onclick="editDepense('${dep.id}')" style="color:var(--amber)">✎</button>
      <button class="del" onclick="removeDepense('${dep.id}')">✕</button>
    </div>
  `).join('') || '<div class="empty">Aucune dépense enregistrée</div>';
}

async function addDepense(){
  const motif = document.getElementById('depenseMotif')?.value.trim();
  const montant = num(document.getElementById('depenseMontant')?.value);

  if(!motif){ alert('Indiquez le motif de la dépense.'); return; }
  if(montant <= 0){ alert('Indiquez un montant valide.'); return; }

  const time = new Date().toLocaleTimeString('fr-FR', { hour:'2-digit', minute:'2-digit' });

  if(currentEditDepenseId){
    const dep = pompisteState.depenses.find(d => d.id === currentEditDepenseId);
    if(dep){ dep.motif = motif; dep.montant = montant; }
    currentEditDepenseId = null;
  }else{
    pompisteState.depenses.push({ id: uid(), motif, montant, time });
  }

  clearDepenseForm();
  renderDepenses();
  updateServiceSummary();
  await persistPompiste();
}

function clearDepenseForm(){
  const motif = document.getElementById('depenseMotif');
  const montant = document.getElementById('depenseMontant');
  if(motif) motif.value = '';
  if(montant) montant.value = '';

  const btn = document.getElementById('addDepenseBtn');
  if(btn) btn.textContent = '+ Ajouter la dépense';
}

function editDepense(id){
  const dep = pompisteState.depenses.find(d => d.id === id);
  if(!dep) return;

  currentEditDepenseId = id;

  const motif = document.getElementById('depenseMotif');
  const montant = document.getElementById('depenseMontant');
  if(motif) motif.value = dep.motif;
  if(montant) montant.value = dep.montant;

  const btn = document.getElementById('addDepenseBtn');
  if(btn) btn.textContent = '✓ Enregistrer la modification';
}

async function removeDepense(id){
  if(!confirm('Supprimer cette dépense ?')) return;

  pompisteState.depenses = pompisteState.depenses.filter(d => d.id !== id);
  renderDepenses();
  updateServiceSummary();
  await persistPompiste();
}

// ---------- Ventes à crédit ----------

let currentEditCreditId = null;

function renderClientCredits(){
  const box = document.getElementById('creditsList');
  if(!box) return;

  box.innerHTML = (pompisteState.clientCredits || []).map(c => `
    <div class="list-item">
      <span class="ic">🧾</span>
      <div class="info">
        <div class="t">${escapeHtml(c.client)}</div>
        <div class="s">${escapeHtml(c.time || '')}${c.note ? ' · ' + escapeHtml(c.note) : ''}</div>
      </div>
      <span class="amt">${fmt(c.montant)} F</span>
      <button class="del" onclick="editClientCredit('${c.id}')" style="color:var(--amber)">✎</button>
      <button class="del" onclick="removeClientCredit('${c.id}')">✕</button>
    </div>
  `).join('') || '<div class="empty">Aucune vente à crédit enregistrée</div>';

  const count = document.getElementById('creditCount');
  if(count) count.textContent = (pompisteState.clientCredits || []).length ? `(${pompisteState.clientCredits.length})` : '';
}

function renderClientCreditsReadOnly(list){
  if(!Array.isArray(list) || !list.length){
    return '<div class="empty">Aucune vente à crédit</div>';
  }

  return list.map(c => `
    <div class="list-item">
      <span class="ic">🧾</span>
      <div class="info">
        <div class="t">${escapeHtml(c.client)}</div>
        <div class="s">${escapeHtml(c.time || '')}${c.note ? ' · ' + escapeHtml(c.note) : ''}</div>
      </div>
      <span class="amt">${fmt(c.montant)} F</span>
    </div>
  `).join('');
}

async function addClientCredit(){
  const client = document.getElementById('creditClient')?.value.trim();
  const montant = num(document.getElementById('creditMontant')?.value);
  const note = document.getElementById('creditNote')?.value.trim() || '';

  if(!client){ alert('Indiquez le nom du client.'); return; }
  if(montant <= 0){ alert('Indiquez un montant valide.'); return; }

  const time = new Date().toLocaleTimeString('fr-FR', { hour:'2-digit', minute:'2-digit' });

  if(currentEditCreditId){
    const c = pompisteState.clientCredits.find(c => c.id === currentEditCreditId);
    if(c){ c.client = client; c.montant = montant; c.note = note; }
    currentEditCreditId = null;
  }else{
    pompisteState.clientCredits.push({ id: uid(), client, montant, note, time });
  }

  clearCreditForm();
  renderClientCredits();
  updateServiceSummary();
  await persistPompiste();
}

function clearCreditForm(){
  ['creditClient','creditMontant','creditNote'].forEach(id => {
    const el = document.getElementById(id);
    if(el) el.value = '';
  });

  const btn = document.getElementById('addCreditBtn');
  if(btn) btn.textContent = '+ Enregistrer la vente à crédit';
}

function editClientCredit(id){
  const c = pompisteState.clientCredits.find(c => c.id === id);
  if(!c) return;

  currentEditCreditId = id;

  const client = document.getElementById('creditClient');
  const montant = document.getElementById('creditMontant');
  const note = document.getElementById('creditNote');

  if(client) client.value = c.client;
  if(montant) montant.value = c.montant;
  if(note) note.value = c.note || '';

  const btn = document.getElementById('addCreditBtn');
  if(btn) btn.textContent = '✓ Enregistrer la modification';
}

async function removeClientCredit(id){
  if(!confirm('Supprimer cette vente à crédit ?')) return;

  pompisteState.clientCredits = pompisteState.clientCredits.filter(c => c.id !== id);
  renderClientCredits();
  updateServiceSummary();
  await persistPompiste();
}

// ============================================================
// CLÔTURE / SITUATION
// ============================================================

function goToClosing(){
  showStage('cloture');
}

function computeAndShowSituation(readOnly = false, historyData = null){
  const d = historyData || pompisteState;
  const t = shiftTotals(d);
  const isHistory = !!historyData;

  const dateEl = document.getElementById('situationDate');
  if(dateEl){
    dateEl.textContent = isHistory && d.closedAt
      ? new Date(d.closedAt).toLocaleDateString('fr-FR', { day:'numeric', month:'long', year:'numeric' })
      : new Date().toLocaleDateString('fr-FR', { day:'numeric', month:'long', year:'numeric' });
  }

  const info = document.getElementById('situationInfoBox');
  if(info){
    const statutLine = d.status === 'validated'
      ? `<div class="summary-line"><span>Statut</span><span class="v" style="color:var(--good)">✓ Validé${d.validatedBy ? ' par ' + escapeHtml(d.validatedBy) : ''}</span></div>`
      : d.status === 'closed'
        ? `<div class="summary-line"><span>Statut</span><span class="v" style="color:var(--amber)">Clôturé — en attente de validation</span></div>`
        : '';
    info.innerHTML = `
      <div class="summary-line"><span>Station</span><span class="v">${escapeHtml(d.stationName || '—')}</span></div>
      <div class="summary-line"><span>Pompiste</span><span class="v">${escapeHtml(d.pompisteName || '—')}</span></div>
      <div class="summary-line"><span>Poste / Îlot</span><span class="v">${escapeHtml(d.posteNumber || '—')} / ${escapeHtml(d.ilotNumber || '—')}</span></div>
      ${d.quartLabel ? `<div class="summary-line"><span>Quart</span><span class="v">${escapeHtml(d.quartLabel)}</span></div>` : ''}
      ${statutLine}
    `;
  }

  const box = document.getElementById('situationBox');
  if(box){
    const ok = t.ecart >= 0;
    box.innerHTML = `
      <div class="situation-box ${ok ? 'ok' : 'bad'}">
        <div class="tag">${t.ecart === 0 ? 'Caisse juste' : t.ecart < 0 ? 'Manquant' : 'Excédent'}</div>
        <div class="amount">${t.ecart > 0 ? '+' : ''}${fmt(t.ecart)} F</div>
        <div class="hint">Reçu (${fmt(t.totalRecu)}) + Dépenses (${fmt(t.totalDepenses)}) + Crédits (${fmt(t.totalCredits)}) − Vendu (${fmt(t.totalCA)})</div>
      </div>
    `;
  }

  const fuelBox = document.getElementById('situationFuels');
  if(fuelBox){
    const labeledFuels = withComputedFuelLabels(normalizeFuels(d.fuels));
    fuelBox.innerHTML = labeledFuels.map(f => `
      <div class="summary-line"><span>${escapeHtml(f.label)} <span style="color:var(--muted)">— ${fmt(f.opening)} → ${fmt(f.closing)}</span></span><span class="v">${fmt(calculateFuelSale(f).montant)} F</span></div>
    `).join('') || '<div class="empty">Aucune donnée</div>';
  }

  const gazBox = document.getElementById('situationGaz');
  if(gazBox){
    gazBox.innerHTML = t.gazSales.map(g => `
      <div class="summary-line"><span>${escapeHtml(g.label)} <span style="color:var(--muted)">— ${g.recharges} rech. / ${g.consignes} cons.</span></span><span class="v">${fmt(g.montant)} F</span></div>
    `).join('') || '<div class="empty">Aucune donnée</div>';
  }

  const payBox = document.getElementById('situationPay');
  if(payBox){
    payBox.innerHTML = VTYPES.map(v => `
      <div class="summary-line"><span>${v.ic} ${escapeHtml(v.label)}</span><span class="v">${fmt(t.pay[v.key])} F</span></div>
    `).join('');
  }

  const versementsBox = document.getElementById('situationVersementsList');
  if(versementsBox) versementsBox.innerHTML = renderVersementsReadOnly(d.versements);

  const depensesBox = document.getElementById('situationDepenses');
  if(depensesBox){
    depensesBox.innerHTML = (d.depenses || []).map(dep => `
      <div class="summary-line"><span>${escapeHtml(dep.motif)}</span><span class="v">-${fmt(dep.montant)} F</span></div>
    `).join('') || '<div class="empty">Aucune dépense</div>';
  }

  const creditsBox = document.getElementById('situationCredits');
  if(creditsBox) creditsBox.innerHTML = renderClientCreditsReadOnly(d.clientCredits);

  const finalBox = document.getElementById('situationFinal');
  if(finalBox){
    finalBox.innerHTML = `
      <div class="summary-line total"><span>Vendu théorique</span><span class="v">${fmt(t.totalCA)} F</span></div>
      <div class="summary-line total"><span>Total reçu</span><span class="v">${fmt(t.totalRecu)} F</span></div>
      <div class="summary-line total"><span>Total dépenses</span><span class="v">${fmt(t.totalDepenses)} F</span></div>
      <div class="summary-line total"><span>Total ventes à crédit</span><span class="v">${fmt(t.totalCredits)} F</span></div>
    `;
  }

  const liveButtons = document.getElementById('situationLiveButtons');
  const logoutBtn = document.getElementById('situationLogoutBtn');
  const historyButtons = document.getElementById('situationHistoryButtons');
  const modifyBtn = document.getElementById('situationModifyBtn');

  if(liveButtons) liveButtons.classList.toggle('hidden', isHistory);
  if(logoutBtn) logoutBtn.classList.toggle('hidden', isHistory);
  if(historyButtons) historyButtons.classList.toggle('hidden', !isHistory);
  if(modifyBtn) modifyBtn.classList.toggle('hidden', d.status === 'validated');

  window._lastSituation = t;
  window._lastSituationData = d;
  showStage('situation');
}

async function closePompisteShift(){
  const sigInput = document.getElementById('signatureInput');
  const signature = sigInput ? sigInput.value.trim() : '';
  const msg = document.getElementById('signatureMsg');

  if(!signature){
    if(msg){ msg.textContent = 'Veuillez taper votre nom pour signer avant de clôturer.'; msg.style.color = 'var(--bad)'; }
    return;
  }

  pompisteState.signature = signature;
  pompisteState.status = 'closed';
  pompisteState.closedAt = new Date().toISOString();

  const ok = await persistPompiste();

  if(ok){
    if(msg){ msg.textContent = '✓ Service clôturé et archivé.'; msg.style.color = 'var(--good)'; }
    computeAndShowSituation(true);
  }else{
    if(msg){ msg.textContent = "Échec de l'enregistrement : " + (window._lastShiftError || 'vérifiez votre connexion.'); msg.style.color = 'var(--bad)'; }
  }
}

async function backToService(){
  if(pompisteState.status === 'validated'){
    alert("Ce service a été validé par un responsable et ne peut plus être modifié directement. Contactez votre superviseur ou gérant pour toute correction.");
    return;
  }

  // Si le poste avait été clôturé (mais pas encore validé), on le rouvre pour permettre la correction
  // (il faudra re-signer pour le re-clôturer)
  if(pompisteState.status === 'closed'){
    pompisteState.status = 'open';
    await persistPompiste();
  }

  renderPompisteService();
  showStage('service');
}

function shareSituationWhatsApp(){
  const t = window._lastSituation;
  const d = window._lastSituationData;
  if(!t || !d) return;

  const dateStr = d.closedAt
    ? new Date(d.closedAt).toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long', year:'numeric' })
    : new Date().toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long', year:'numeric' });

  let msg = `*Situation service du ${dateStr}*\n`;
  if(d.stationName) msg += `Station : ${d.stationName}\n`;
  if(d.pompisteName) msg += `Pompiste : ${d.pompisteName}\n`;
  if(d.posteNumber || d.ilotNumber) msg += `Poste / Îlot : ${d.posteNumber || '—'} / ${d.ilotNumber || '—'}\n`;
  if(d.quartLabel) msg += `Quart : ${d.quartLabel}\n`;

  msg += `\n⛽ *INDEX CARBURANTS*\n`;
  const labeledFuels = withComputedFuelLabels(normalizeFuels(d.fuels));
  if(!labeledFuels.length){
    msg += `Aucune donnée\n`;
  }else{
    labeledFuels.forEach(fuel => {
      const sale = calculateFuelSale(fuel);
      msg += `${fuel.label} : ${fmt(fuel.opening)} → ${fmt(fuel.closing)} (${sale.qty.toFixed(1)} L) = ${fmt(sale.montant)} F\n`;
    });
  }

  msg += `\n🔥 *GAZ*\n`;
  Object.entries(normalizeGaz(d.gaz)).forEach(([type, gaz]) => {
    const sale = calculateGazSale(gaz, type);
    msg += `${gasTypeLabel(type)} : ${gaz.recharge} rech. / ${gaz.consigne} cons. = ${fmt(sale.montant)} F\n`;
  });

  const versements = d.versements || [];
  msg += `\n💳 *VERSEMENTS* (${versements.length})\n`;
  if(!versements.length){
    msg += `Aucun\n`;
  }else{
    versements.forEach(v => {
      const type = VTYPES.find(x => x.key === v.type);
      let line = `${v.time || ''} ${type ? type.label : v.type} : +${fmt(v.montant)} F`;
      if(v.reference) line += ` · Réf. ${v.reference}`;
      msg += line + '\n';
    });
  }

  const depenses = d.depenses || [];
  msg += `\n🧺 *DÉPENSES* (${depenses.length})\n`;
  if(!depenses.length){
    msg += `Aucune\n`;
  }else{
    depenses.forEach(dep => {
      msg += `${dep.time || ''} ${dep.motif} : -${fmt(dep.montant)} F\n`;
    });
  }

  const credits = d.clientCredits || [];
  if(credits.length){
    msg += `\n🧾 *VENTES À CRÉDIT* (${credits.length})\n`;
    credits.forEach(c => {
      let line = `${c.time || ''} ${c.client} : ${fmt(c.montant)} F`;
      if(c.note) line += ` · ${c.note}`;
      msg += line + '\n';
    });
  }

  msg += `\n*RÉCAPITULATIF*\n`;
  msg += `Vendu théorique : ${fmt(t.totalCA)} F\n`;
  msg += `Total reçu : ${fmt(t.totalRecu)} F\n`;
  msg += `Dépenses : ${fmt(t.totalDepenses)} F\n`;
  msg += `Ventes à crédit : ${fmt(t.totalCredits)} F\n`;
  msg += `Écart : ${t.ecart > 0 ? '+' : ''}${fmt(t.ecart)} F ${t.ecart < 0 ? '(manquant)' : t.ecart > 0 ? '(excédent)' : '(caisse juste)'}\n`;

  if(d.signature) msg += `\n_Signé par ${d.signature}_`;

  window.open('https://wa.me/?text=' + encodeURIComponent(msg), '_blank');
}

// ============================================================
// HISTORIQUE POMPISTE
// ============================================================

async function loadPompisteHistory(){
  const box = document.getElementById('history');
  if(!box || !currentUser) return;

  box.innerHTML = '<div class="empty">Chargement…</div>';

  try{
    const { data, error } = await sb.from('shifts')
      .select('shift_date,data')
      .eq('user_id', currentUser.id)
      .order('shift_date', { ascending:false })
      .limit(90);

    if(error) throw error;

    historyCache = (data || []).filter(r => r.data && (r.data.status === 'closed' || r.data.status === 'validated'));

    if(!historyCache.length){
      box.innerHTML = '<div class="empty">Aucune journée clôturée pour le moment.</div>';
      return;
    }

    box.innerHTML = historyCache.map(r => {
      const t = shiftTotals(r.data);
      const d = new Date(r.shift_date + 'T00:00:00');
      return `
        <div class="hist-item" onclick="openPompisteHistoryDetail('${r.shift_date}')" style="cursor:pointer">
          <div class="date">
            ${d.toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long' })}
            <small>Vendu ${fmt(t.totalCA)} F · Reçu ${fmt(t.totalRecu)} F</small>
          </div>
          <div class="he ${t.ecart < 0 ? 'bad' : 'good'}">${t.ecart > 0 ? '+' : ''}${fmt(t.ecart)}</div>
        </div>
      `;
    }).join('');
  }catch(e){
    box.innerHTML = '<div class="empty">Erreur de chargement : ' + escapeHtml(e.message) + '</div>';
  }
}

function openPompisteHistoryDetail(dateStr){
  const row = historyCache.find(r => r.shift_date === dateStr);
  if(!row) return;

  computeAndShowSituation(true, row.data);
}

// ============================================================
// INITIALISATION AUTOMATIQUE
// ============================================================

document.addEventListener('DOMContentLoaded', async function(){
  try{
    await checkSession();
  }catch(e){
    console.error('Initialisation :', e);
  }
});

sb.auth.onAuthStateChange(async (event, session) => {
  if(event === 'SIGNED_IN' && session?.user){
    currentUser = session.user;
    await loadCurrentProfile();
  }

  if(event === 'SIGNED_OUT'){
    currentUser = null;
    showLogin();
  }
});

// ============================================================
// ESPACE SUPERVISEUR
// ============================================================

function showSupStage(stage){
  document.querySelectorAll('#supervisorRoot .view').forEach(v => v.classList.remove('active'));
  const target = document.getElementById('view-sup-' + stage);
  if(target) target.classList.add('active');
  if(stage === 'performance') loadSupervisorPerformance();
  scrollToTop();
}

async function initSupervisor(){
  initPerformanceDates();
  hideAllRoots();
  const root = document.getElementById('supervisorRoot');
  if(root) root.classList.remove('hidden');

  if(!profileInfo.station_name){
    showSupStage('station-setup');
  }else{
    document.getElementById('supStationName').textContent = profileInfo.station_name;
    document.getElementById('supStationLine').textContent = 'Superviseur — ' + profileInfo.station_name;
    showSupStage('list');
    await loadSupervisorPompistes();
    await loadSupervisorDecisionDashboard();
    await loadSupervisorFuelTankOptions();
    await renderFuelTankDashboard('chef');
    if(window.maStationChefRefresh) clearInterval(window.maStationChefRefresh);
    window.maStationChefRefresh = setInterval(() => {
      if(document.getElementById('view-sup-list')?.classList.contains('active')) loadSupervisorDecisionDashboard();
    }, 60000);
  }
}

async function saveSupervisorStation(){
  const val = document.getElementById('supStationInput').value.trim();
  const msg = document.getElementById('supSetupMsg');

  if(!val){
    msg.textContent = 'Indiquez le nom de la station.';
    msg.style.color = 'var(--bad)';
    return;
  }

  try{
    const { error } = await sb.from('profiles').upsert({ id: currentUser.id, station_name: val, role: 'superviseur' });
    if(error) throw error;

    profileInfo.station_name = val;
    document.getElementById('supStationName').textContent = val;
    document.getElementById('supStationLine').textContent = 'Superviseur — ' + val;

    showSupStage('list');
    await loadSupervisorPompistes();
    await loadSupervisorDecisionDashboard();
    await loadSupervisorFuelTankOptions();
    await renderFuelTankDashboard('chef');
    if(window.maStationChefRefresh) clearInterval(window.maStationChefRefresh);
    window.maStationChefRefresh = setInterval(() => {
      if(document.getElementById('view-sup-list')?.classList.contains('active')) loadSupervisorDecisionDashboard();
    }, 60000);
  }catch(e){
    msg.textContent = 'Erreur : ' + e.message;
    msg.style.color = 'var(--bad)';
  }
}

// ============================================================
// CONFIGURATION DES PRIX (superviseur uniquement)
// ============================================================

// ============================================================
// PERSONNEL & QR DE LA STATION (superviseur uniquement)
// ============================================================

// Client Supabase temporaire, sans persistance de session : permet de créer un
// compte pour un membre du personnel SANS déconnecter le superviseur en cours
// (signUp() bascule sinon automatiquement la session sur le nouveau compte).
function makeTempAuthClient(){
  return window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

function stationSlug(name){
  return String(name || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '') || 'station';
}

function nameSlug(name){
  return stationSlug(name) || 'personne';
}

// ============================================================
// INCIDENTS
// ============================================================

function graviteLabel(g){
  return { info:'🟢 Information', important:'🟡 Important', urgent:'🔴 Urgent' }[g] || g;
}

function incidentTypeLabel(t){
  return {
    panne_pompe:'Panne de pompe', probleme_caisse:'Problème de caisse',
    erreur_versement:'Erreur de versement', probleme_client:'Problème client',
    probleme_connexion:'Problème de connexion', probleme_materiel:'Problème matériel',
    autre:'Autre'
  }[t] || t;
}

async function loadIncidents(){
  const box = document.getElementById('incidentsList');
  if(!box) return;
  box.innerHTML = '<div class="empty">Chargement…</div>';

  try{
    const { data, error } = await sb.from('incidents')
      .select('*')
      .eq('station_name', profileInfo.station_name)
      .order('created_at', { ascending:false })
      .limit(100);
    if(error) throw error;

    if(!data || !data.length){
      box.innerHTML = '<div class="empty">Aucun incident signalé</div>';
      return;
    }

    box.innerHTML = data.map(inc => {
      const d = new Date(inc.created_at);
      const statutColor = inc.statut === 'resolu' ? 'var(--good)' : inc.statut === 'en_cours' ? 'var(--amber)' : 'var(--bad)';
      return `
        <div class="list-item" style="align-items:flex-start">
          <span class="ic">${inc.gravite === 'urgent' ? '🔴' : inc.gravite === 'important' ? '🟡' : '🟢'}</span>
          <div class="info">
            <div class="t">${escapeHtml(incidentTypeLabel(inc.type))}</div>
            <div class="s">${escapeHtml(inc.description || '')}</div>
            <div class="s">${escapeHtml(inc.pompiste_name || inc.reported_by || '')} · ${d.toLocaleDateString('fr-FR')} ${d.toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit'})}</div>
            <select onchange="updateIncidentStatus('${inc.id}', this.value)" style="margin-top:6px;font-size:11px;padding:6px;border-radius:8px;border:1px solid var(--line)">
              <option value="ouvert" ${inc.statut === 'ouvert' ? 'selected' : ''}>Ouvert</option>
              <option value="en_cours" ${inc.statut === 'en_cours' ? 'selected' : ''}>En cours</option>
              <option value="resolu" ${inc.statut === 'resolu' ? 'selected' : ''}>Résolu</option>
            </select>
          </div>
          <span class="amt" style="color:${statutColor};font-size:10px;white-space:nowrap">${inc.statut === 'resolu' ? 'Résolu' : inc.statut === 'en_cours' ? 'En cours' : 'Ouvert'}</span>
        </div>
      `;
    }).join('');
  }catch(e){
    box.innerHTML = '<div class="empty">Erreur : ' + escapeHtml(e.message) + '</div>';
  }
}

async function updateIncidentStatus(id, statut){
  try{
    const { error } = await sb.from('incidents').update({ statut, updated_at: new Date().toISOString() }).eq('id', id);
    if(error) throw error;
  }catch(e){
    alert('Erreur : ' + e.message);
  }
  await loadIncidents();
}

// ============================================================
// RAPPORT DU JOUR (station entière) + partage WhatsApp
// ============================================================

let lastStationReport = null;

async function generateStationReport(){
  const dateInput = document.getElementById('reportDate');
  if(dateInput && !dateInput.value) dateInput.value = todayDate();
  const dateStr = dateInput?.value || todayDate();

  const box = document.getElementById('stationReportBox');
  const shareBtn = document.getElementById('reportShareBtn');
  if(box) box.innerHTML = '<div class="empty">Calcul en cours…</div>';

  try{
    const { data: pompistes, error } = await sb.from('profiles')
      .select('id,full_name')
      .eq('station_name', profileInfo.station_name)
      .eq('role', 'pompiste');
    if(error) throw error;

    const list = pompistes || [];
    const rep = {
      dateStr, station: profileInfo.station_name, gerant: profileInfo.full_name || '',
      pompistes: list.length, services: 0, ouverts: 0, clotures: 0, valides: 0,
      ca: 0, carburants: 0, gaz: 0, recu: 0, depenses: 0, credits: 0,
      pay: {}, parQuart: {}, parProduitCarburant: {}, parProduitGaz: {}
    };
    VTYPES.forEach(v => { rep.pay[v.key] = 0; });

    for(const p of list){
      const { data: row } = await sb.from('shifts').select('data').eq('user_id', p.id).eq('shift_date', dateStr).maybeSingle();
      const d = row && row.data;
      if(!d || !d.status || d.status === 'none') continue;

      rep.services++;
      if(d.status === 'open') rep.ouverts++;
      else if(d.status === 'closed') rep.clotures++;
      else if(d.status === 'validated') rep.valides++;

      const t = shiftTotals(d);
      rep.ca += t.totalCA;
      rep.carburants += t.fuelSales.reduce((s, f) => s + f.montant, 0);
      rep.gaz += t.gazSales.reduce((s, g) => s + g.montant, 0);

      t.fuelSales.forEach(f => {
        const key = f.label.replace(/\s*\d+$/, '').trim(); // "Super 1" -> "Super"
        if(!rep.parProduitCarburant[key]) rep.parProduitCarburant[key] = { qty:0, montant:0 };
        rep.parProduitCarburant[key].qty += f.qty;
        rep.parProduitCarburant[key].montant += f.montant;
      });
      t.gazSales.forEach(g => {
        if(!rep.parProduitGaz[g.label]) rep.parProduitGaz[g.label] = { montant:0 };
        rep.parProduitGaz[g.label].montant += g.montant;
      });
      rep.recu += t.totalRecu;
      rep.depenses += t.totalDepenses;
      rep.credits += t.totalCredits;
      VTYPES.forEach(v => { rep.pay[v.key] += num(t.pay[v.key]); });

      const qLabel = d.quartLabel || 'Sans quart';
      if(!rep.parQuart[qLabel]) rep.parQuart[qLabel] = { ca:0, recu:0, ecart:0, services:0 };
      rep.parQuart[qLabel].ca += t.totalCA;
      rep.parQuart[qLabel].recu += t.totalRecu;
      rep.parQuart[qLabel].ecart += t.ecart;
      rep.parQuart[qLabel].services++;
    }

    rep.ecart = rep.recu + rep.depenses + rep.credits - rep.ca;
    lastStationReport = rep;

    const dObj = new Date(dateStr + 'T00:00:00');
    const dateLabel = dObj.toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long', year:'numeric' });

    const quartRows = Object.entries(rep.parQuart).map(([label, q]) => `
      <div class="row"><span>${escapeHtml(label)} (${q.services})</span><span>CA ${fmt(q.ca)} · écart ${q.ecart > 0 ? '+' : ''}${fmt(q.ecart)}</span></div>
    `).join('');

    const payRows = VTYPES.filter(v => rep.pay[v.key] > 0).map(v => `
      <div class="row"><span>${v.ic} ${escapeHtml(v.label)}</span><span>${fmt(rep.pay[v.key])} F</span></div>
    `).join('');

    const carburantRows = Object.entries(rep.parProduitCarburant).map(([label, c]) => `
      <div class="row"><span>${escapeHtml(label)} <span style="color:var(--muted)">— ${c.qty.toFixed(1)} L</span></span><span>${fmt(c.montant)} F</span></div>
    `).join('');

    const gazRows = Object.entries(rep.parProduitGaz).map(([label, g]) => `
      <div class="row"><span>${escapeHtml(label)}</span><span>${fmt(g.montant)} F</span></div>
    `).join('');

    if(box){
      box.innerHTML = `
        <div class="row"><span>Date</span><span>${escapeHtml(dateLabel)}</span></div>
        <div class="row"><span>Services (ouverts / clôturés / validés)</span><span>${rep.services} (${rep.ouverts} / ${rep.clotures} / ${rep.valides})</span></div>
        ${carburantRows ? '<div class="row"><span><b>Carburants</b></span><span></span></div>' + carburantRows : ''}
        <div class="row"><span>Total carburants</span><span>${fmt(rep.carburants)} F</span></div>
        ${gazRows ? '<div class="row"><span><b>Gaz</b></span><span></span></div>' + gazRows : ''}
        <div class="row"><span>Total gaz</span><span>${fmt(rep.gaz)} F</span></div>
        <div class="row total"><span>Chiffre d'affaires</span><span>${fmt(rep.ca)} F</span></div>
        <div class="row"><span><b>Versements</b></span><span></span></div>
        ${payRows}
        <div class="row total"><span>Total versements</span><span>${fmt(rep.recu)} F</span></div>
        <div class="row"><span>Dépenses</span><span>${fmt(rep.depenses)} F</span></div>
        <div class="row"><span>Crédits</span><span>${fmt(rep.credits)} F</span></div>
        <div class="row total"><span>Écart</span><span style="color:${rep.ecart < 0 ? 'var(--bad)' : 'var(--good)'}">${rep.ecart > 0 ? '+' : ''}${fmt(rep.ecart)} F</span></div>
        ${quartRows ? '<div class="row"><span><b>Par quart</b></span><span></span></div>' + quartRows : ''}
      `;
    }
    if(shareBtn) shareBtn.classList.toggle('hidden', rep.services === 0);
  }catch(e){
    if(box) box.innerHTML = '<div class="empty">Erreur : ' + escapeHtml(e.message) + '</div>';
  }
}

function shareStationReportWhatsApp(){
  const r = lastStationReport;
  if(!r) return;

  const dObj = new Date(r.dateStr + 'T00:00:00');
  const dateLabel = dObj.toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long', year:'numeric' });

  let msg = `*MA STATION — RAPPORT JOURNALIER*\n\n`;
  msg += `Station : ${r.station}\nDate : ${dateLabel}\n\n`;
  msg += `Services : ${r.services} (${r.ouverts} en cours, ${r.clotures} clôturés, ${r.valides} validés)\n\n`;

  const carburantEntries = Object.entries(r.parProduitCarburant || {});
  if(carburantEntries.length){
    msg += `*Carburants*\n`;
    carburantEntries.forEach(([label, c]) => { msg += `• ${label} : ${c.qty.toFixed(1)} L — ${fmt(c.montant)} F\n`; });
  }
  msg += `Total carburants : ${fmt(r.carburants)} F\n\n`;

  const gazEntries = Object.entries(r.parProduitGaz || {});
  if(gazEntries.length){
    msg += `*Gaz*\n`;
    gazEntries.forEach(([label, g]) => { msg += `• ${label} : ${fmt(g.montant)} F\n`; });
  }
  msg += `Total gaz : ${fmt(r.gaz)} F\n`;
  msg += `*CA : ${fmt(r.ca)} F*\n\n`;

  msg += `*Versements : ${fmt(r.recu)} F*\n`;
  VTYPES.filter(v => r.pay[v.key] > 0).forEach(v => { msg += `• ${v.label} : ${fmt(r.pay[v.key])} F\n`; });

  msg += `\nDépenses : ${fmt(r.depenses)} F\nCrédits : ${fmt(r.credits)} F\n`;
  msg += `*Écart : ${r.ecart > 0 ? '+' : ''}${fmt(r.ecart)} F* ${r.ecart < 0 ? '(manquant)' : r.ecart > 0 ? '(excédent)' : '(caisse juste)'}\n`;

  const quarts = Object.entries(r.parQuart);
  if(quarts.length){
    msg += `\n*Par quart*\n`;
    quarts.forEach(([label, q]) => {
      msg += `• ${label} : CA ${fmt(q.ca)} F · écart ${q.ecart > 0 ? '+' : ''}${fmt(q.ecart)} F\n`;
    });
  }

  if(r.gerant) msg += `\nGérant : ${r.gerant}`;

  window.open('https://wa.me/?text=' + encodeURIComponent(msg), '_blank');
}

function setGerantPanel(panel){
  const target = ['settings','performance'].includes(panel) ? panel : 'dashboard';
  document.querySelectorAll('#gerMainContent [data-ger-panel]').forEach(section => {
    section.classList.toggle('hidden', section.getAttribute('data-ger-panel') !== target);
  });
  document.querySelectorAll('#gerMainContent [data-ger-tab]').forEach(button => {
    button.classList.toggle('active', button.getAttribute('data-ger-tab') === target);
  });
  if(target === 'dashboard') loadGerantDashboard();
  if(target === 'performance') loadGerantPerformance();
  if(target === 'settings'){
    if(typeof loadShiftPlanning === 'function'){
      const month = document.getElementById('shiftPlanningMonth');
      if(month && !month.value){
        const d = new Date();
        month.value = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
      }
    }
  }
  scrollToTop();
}

function gerantSetText(id, value){
  const el = document.getElementById(id);
  if(el) el.textContent = value;
}

function gerantDateLabel(dateStr){
  return new Date(dateStr + 'T00:00:00').toLocaleDateString('fr-FR', { day:'2-digit', month:'short' });
}


// ============================================================
// SUIVI DES CUVES — lecture des niveaux enregistrés dans Supabase
// Les niveaux sont actualisés côté base par le trigger fuel_sales.
// ============================================================

function fuelTankProductLabel(type){
  const labels = {
    essence:'Essence', super:'Super', supercarburant:'Super',
    diesel:'Diesel', gazole:'Gazole', premium:'Premium',
    super_diesel:'Super Diesel', petrole:'Pétrole'
  };
  const key = String(type || '').toLowerCase().replace(/[\s-]+/g, '_');
  return labels[key] || String(type || 'Carburant').replace(/_/g, ' ');
}

function fuelTankPercent(tank){
  const capacity = num(tank.capacity_liters);
  const level = num(tank.current_level_liters);
  return capacity > 0 ? Math.max(0, Math.min(100, level / capacity * 100)) : 0;
}

async function renderFuelTankDashboard(view, targetId){
  const stationId = profileInfo.station_id;
  let target = targetId ? document.getElementById(targetId) : null;

  if(view === 'chef' && !target){
    const root = document.getElementById('view-sup-list') || document.getElementById('supervisorRoot');
    if(root){
      target = document.getElementById('supFuelTankPanel');
      if(!target){
        target = document.createElement('section');
        target.id = 'supFuelTankPanel';
        target.style.cssText = 'margin:16px 0;padding:16px;border:1px solid var(--line,#dce3ed);border-radius:14px;background:var(--card,#fff)';
        root.appendChild(target);
      }
    }
  }
  if(!target) return;

  if(!stationId){
    target.innerHTML = '<div class="empty">Le suivi des cuves nécessite un identifiant station (station_id) associé au profil.</div>';
    return;
  }

  target.innerHTML = '<div class="empty">Chargement des niveaux de cuves…</div>';
  try{
    const { data, error } = await sb.from('fuel_tanks')
      .select('id,tank_number,product_type,capacity_liters,current_level_liters,alert_threshold_percent,last_delivery_date,next_delivery_date,updated_at')
      .eq('station_id', stationId)
      .order('tank_number', { ascending:true });
    if(error) throw error;

    if(!Array.isArray(data) || !data.length){
      target.innerHTML = '<div class="empty">Aucune cuve configurée pour cette station.</div>';
      return;
    }

    const tanks = data;
    const lowCount = tanks.filter(t => fuelTankPercent(t) <= num(t.alert_threshold_percent || 15)).length;
    target.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:12px">
        <div><strong>⛽ Niveaux des cuves</strong><div class="s">Niveaux enregistrés dans Supabase</div></div>
        <button class="btn secondary" type="button" onclick="renderFuelTankDashboard('${view}','${targetId || 'supFuelTankPanel'}')">↻ Actualiser</button>
      </div>
      ${lowCount ? `<div style="padding:10px;margin-bottom:10px;border-radius:10px;background:#fff3e0;color:#8a4b08">⚠️ ${lowCount} cuve(s) sous le seuil d’alerte</div>` : '<div style="padding:10px;margin-bottom:10px;border-radius:10px;background:#eaf7ef;color:#176b3a">✓ Aucun niveau bas détecté</div>'}
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px">
      ${tanks.map(t => {
        const capacity = num(t.capacity_liters);
        const level = num(t.current_level_liters);
        const pct = fuelTankPercent(t);
        const threshold = num(t.alert_threshold_percent || 15);
        const low = pct <= threshold;
        const color = low ? '#d94841' : pct < 40 ? '#e0a126' : '#159b62';
        return `
          <article style="padding:13px;border:1px solid var(--line,#dce3ed);border-radius:12px;background:var(--bg,#f7f9fc)">
            <div style="display:flex;justify-content:space-between;gap:8px"><strong>Cuve ${escapeHtml(t.tank_number)}</strong><span style="font-size:12px;color:${color};font-weight:700">${pct.toFixed(1).replace('.',',')}%</span></div>
            <div style="font-size:13px;margin:5px 0">${escapeHtml(fuelTankProductLabel(t.product_type))}</div>
            <div style="height:10px;background:#e3e8ef;border-radius:20px;overflow:hidden;margin:10px 0"><div style="height:100%;width:${pct}%;background:${color};border-radius:20px"></div></div>
            <div style="font-weight:700">${fmt(level)} L <span style="font-weight:400;color:var(--muted)">/ ${fmt(capacity)} L</span></div>
            ${low ? `<div style="font-size:12px;color:#d94841;margin-top:6px">⚠️ Niveau bas — seuil ${threshold}%</div>` : ''}
            <div style="font-size:11px;color:var(--muted);margin-top:7px">Mise à jour : ${t.updated_at ? new Date(t.updated_at).toLocaleString('fr-FR') : 'non renseignée'}</div>
          </article>`;
      }).join('')}
      </div>
      <small style="display:block;margin-top:10px;color:var(--muted)">Le niveau affiché dépend des mouvements de ventes et des corrections enregistrés dans la base.</small>
    `;
  }catch(e){
    console.error('Chargement des cuves :', e);
    target.innerHTML = '<div class="empty">Impossible de charger les cuves : ' + escapeHtml(e.message || 'erreur Supabase') + '</div>';
  }
}

async function loadGerantDashboard(){
  const dateEl = document.getElementById('gerDashboardDate');
  const dateTop = document.getElementById('gerDashboardDateTop');
  const today = todayDate();
  const todayLabel = new Date().toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long' });
  if(dateEl) dateEl.textContent = todayLabel;
  if(dateTop) dateTop.textContent = todayLabel;

  try{
    const { data: pompistes, error } = await sb.from('profiles')
      .select('id,full_name,role')
      .eq('station_name', profileInfo.station_name)
      .eq('role', 'pompiste');
    if(error) throw error;

    const list = pompistes || [];
    const ids = list.map(p => p.id).filter(Boolean);
    let shiftRows = [];
    if(ids.length){
      const { data, error: shiftsError } = await sb.from('shifts')
        .select('user_id,shift_date,data')
        .in('user_id', ids)
        .order('shift_date', { ascending:true });
      if(shiftsError) throw shiftsError;
      shiftRows = data || [];
    }

    const activeRows = shiftRows.filter(row => row.data && row.data.status && row.data.status !== 'none');
    const todayRows = activeRows.filter(row => row.shift_date === today);
    let totalCA = 0, totalRecu = 0, totalDepenses = 0, totalCreditsToday = 0;
    let enService = 0, clotures = 0, valides = 0;
    const creditByClient = new Map();
    let totalCreditsAll = 0;

    activeRows.forEach(row => {
      const credits = Array.isArray(row.data.clientCredits) ? row.data.clientCredits : [];
      credits.forEach(c => {
        const amount = num(c.montant);
        if(amount <= 0) return;
        totalCreditsAll += amount;
        const name = String(c.client || 'Client non renseigné').trim() || 'Client non renseigné';
        const key = name.toLocaleLowerCase('fr-FR');
        const current = creditByClient.get(key) || { name, amount:0, count:0 };
        current.amount += amount;
        current.count += 1;
        creditByClient.set(key, current);
      });
    });

    todayRows.forEach(row => {
      const t = shiftTotals(row.data);
      totalCA += t.totalCA;
      totalRecu += t.totalRecu;
      totalDepenses += t.totalDepenses;
      totalCreditsToday += t.totalCredits;
    });

    // Le quart de nuit peut avoir commencé la veille : conserver la même
    // logique de détection que le reste de l'application pour les statuts.
    list.forEach(person => {
      const personRows = shiftRows.filter(r => r.user_id === person.id &&
        (r.shift_date === today || r.shift_date === yesterdayDate()));
      const current = personRows.find(r => r.data && r.data.status === 'open') ||
        personRows.slice().sort((a,b) => b.shift_date.localeCompare(a.shift_date))[0];
      const status = current?.data?.status;
      if(status === 'open') enService++;
      else if(status === 'closed') clotures++;
      else if(status === 'validated') valides++;
    });

    const ecartGlobal = totalRecu + totalDepenses + totalCreditsToday - totalCA;
    const creditClients = [...creditByClient.values()].sort((a,b) => b.amount-a.amount);
    const creditDebtors = creditClients.length;

    gerantSetText('dashPompistesCount', list.length);
    gerantSetText('dashEnService', enService);
    gerantSetText('dashClotures', clotures);
    gerantSetText('dashValides', valides);
    gerantSetText('dashRevenueToday', fmt(totalCA) + ' F');
    gerantSetText('dashExpensesToday', fmt(totalDepenses) + ' F');
    gerantSetText('dashCreditToday', fmt(totalCreditsToday) + ' F');
    gerantSetText('dashCreditOutstanding', fmt(totalCreditsAll) + ' F');
    gerantSetText('dashCreditGranted', fmt(totalCreditsAll) + ' FCFA');
    gerantSetText('dashCreditPaid', 'Non suivi');
    gerantSetText('dashCreditBalance', fmt(totalCreditsAll) + ' FCFA');
    gerantSetText('dashCreditDebtors', creditDebtors);

    const sitBox = document.getElementById('dashSituationBox');
    if(sitBox){
      sitBox.innerHTML = `
        <div class="row"><span>Chiffre d'affaires du jour</span><span>${fmt(totalCA)} F</span></div>
        <div class="row"><span>Total encaissé</span><span>${fmt(totalRecu)} F</span></div>
        <div class="row"><span>Total dépenses</span><span>${fmt(totalDepenses)} F</span></div>
        <div class="row"><span>Total crédits enregistrés aujourd'hui</span><span>${fmt(totalCreditsToday)} F</span></div>
        <div class="row total"><span>Écart global</span><span style="color:${ecartGlobal < 0 ? 'var(--bad)' : 'var(--good)'}">${ecartGlobal > 0 ? '+' : ''}${fmt(ecartGlobal)} F</span></div>
      `;
    }

    const dueBox = document.getElementById('dashCreditDueSummary');
    if(dueBox){
      dueBox.innerHTML = '<div class="empty">Les dates d’échéance et les remboursements ne sont pas encore enregistrés dans les données actuelles.</div>';
    }
    const clientsBox = document.getElementById('dashCreditTopClients');
    if(clientsBox){
      clientsBox.innerHTML = creditClients.length ? creditClients.slice(0,5).map(c => `
        <div class="row"><span>${escapeHtml(c.name)} <small>(${c.count} crédit(s))</small></span><strong>${fmt(c.amount)} F</strong></div>
      `).join('') : '<div class="empty">Aucune vente à crédit enregistrée.</div>';
    }

    // Graphique des ventes sur les 7 derniers jours, à partir des quarts enregistrés.
    const chart = document.getElementById('gerRevenueChart');
    if(chart){
      const daily = [];
      for(let offset=6; offset>=0; offset--){
        const d = new Date(); d.setDate(d.getDate()-offset);
        const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
        const amount = shiftRows.filter(r => r.shift_date === key && r.data && r.data.status !== 'none')
          .reduce((sum,r) => sum + shiftTotals(r.data).totalCA, 0);
        daily.push({ key, label:gerantDateLabel(key), amount });
      }
      const max = Math.max(1, ...daily.map(d => d.amount));
      chart.innerHTML = `<div class="chart-bars" aria-label="Chiffre d'affaires des sept derniers jours">${daily.map(d => `<i title="${escapeHtml(d.label)} : ${fmt(d.amount)} F" style="height:${Math.max(4, d.amount/max*100)}%"></i>`).join('')}</div><div class="gerant-chart-labels">${daily.map(d => `<span>${escapeHtml(d.label)}</span>`).join('')}</div><p>Chiffre d’affaires enregistré · 7 derniers jours</p>`;
    }

    const serviceBox = document.getElementById('gerServicePerformance');
    if(serviceBox){
      serviceBox.innerHTML = `<div class="row"><span>Piste — ventes des pompistes</span><strong>${fmt(totalCA)} F</strong></div><small>Les autres services apparaîtront ici lorsqu’ils enregistreront leurs opérations dans Ma Station.</small>`;
    }

    const staffBox = document.getElementById('gerStaffOverview');
    if(staffBox){
      staffBox.innerHTML = `<div class="row"><span>Pompistes enregistrés</span><strong>${list.length}</strong></div><div class="row"><span>En service aujourd’hui</span><strong>${enService}</strong></div><div class="row"><span>Services clôturés</span><strong>${clotures}</strong></div><div class="row"><span>Services validés</span><strong>${valides}</strong></div>`;
    }

    const alertsBox = document.getElementById('gerAlertsOverview');
    if(alertsBox){
      const openCount = todayRows.filter(r => r.data.status === 'open').length;
      const gaps = todayRows.map(r => ({name:list.find(p=>p.id===r.user_id)?.full_name || 'Pompiste', total:shiftTotals(r.data)}))
        .filter(x => x.total.ecart < 0);
      alertsBox.innerHTML = `<div class="row"><span>Services encore ouverts</span><strong>${openCount}</strong></div><div class="row"><span>Écarts négatifs à vérifier</span><strong>${gaps.length}</strong></div>${gaps.slice(0,4).map(g=>`<div class="row"><span>${escapeHtml(g.name)}</span><strong style="color:var(--bad)">${fmt(g.total.ecart)} F</strong></div>`).join('') || '<small>Aucun écart négatif détecté dans les services du jour.</small>'}`;
    }

    const stockBox = document.getElementById('gerStockOverview');
    if(stockBox){
      stockBox.innerHTML = '<div id="gerFuelTankPanel"><div class="empty">Chargement des niveaux de cuves…</div></div>';
      await renderFuelTankDashboard('gerant', 'gerFuelTankPanel');
    }

    const periodBox = document.getElementById('gerPeriodComparison');
    if(periodBox){
      const now = new Date();
      const getKey = delta => { const d=new Date(now); d.setDate(d.getDate()-delta); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };
      const last7 = shiftRows.filter(r=>r.shift_date>=getKey(6) && r.shift_date<=today).reduce((s,r)=>s+(r.data&&r.data.status!=='none'?shiftTotals(r.data).totalCA:0),0);
      const prev7 = shiftRows.filter(r=>r.shift_date>=getKey(13) && r.shift_date<getKey(6)).reduce((s,r)=>s+(r.data&&r.data.status!=='none'?shiftTotals(r.data).totalCA:0),0);
      const diff = last7-prev7;
      const pct = prev7>0 ? (diff/prev7*100) : null;
      periodBox.innerHTML = `<div class="row"><span>7 derniers jours</span><strong>${fmt(last7)} F</strong></div><div class="row"><span>7 jours précédents</span><strong>${fmt(prev7)} F</strong></div><div class="row"><span>Évolution</span><strong style="color:${diff>=0?'var(--good)':'var(--bad)'}">${diff>0?'+':''}${fmt(diff)} F${pct===null?'':` (${pct>0?'+':''}${pct.toFixed(1)}%)`}</strong></div>`;
    }
  }catch(e){
    console.warn('Tableau de bord gérant indisponible :', e.message);
    const clientsBox = document.getElementById('dashCreditTopClients');
    if(clientsBox) clientsBox.innerHTML = '<div class="empty">Impossible de charger les crédits. Vérifiez les droits d’accès Supabase.</div>';
  }
}


// ============================================================
// PERFORMANCES — lecture des classements enregistrés dans Supabase
// Les droits de périmètre sont appliqués côté serveur (RLS/RPC).
// Cette interface ne fabrique aucun score et ne génère pas de classement.
// ============================================================

const performanceCache = { gerant: [], supervisor: [] };

function performancePeriodLabel(period, dateValue){
  const date = new Date((dateValue || todayDate()) + 'T12:00:00');
  if(period === 'daily') return date.toLocaleDateString('fr-FR');
  if(period === 'weekly'){
    const start = new Date(date);
    const day = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - day);
    const end = new Date(start); end.setDate(end.getDate() + 6);
    return `${start.toLocaleDateString('fr-FR')} – ${end.toLocaleDateString('fr-FR')}`;
  }
  return date.toLocaleDateString('fr-FR', { month:'long', year:'numeric' });
}

function performanceDomainLabel(domain){
  return ({piste:'Piste', boutique:'Boutique', croissanterie:'Croissanterie', baies:'Baies', station:'Station'})[domain] || domain || 'Domaine non renseigné';
}

function performancePositionLabel(row){
  return row.position_code || row.staff_role || 'Fonction non précisée';
}

function performanceNumber(value, suffix=''){
  if(value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  return Number.isFinite(n) ? `${fmt(n)}${suffix}` : '—';
}

function performanceMetricSummary(row){
  const bits = [];
  if(row.sales_total !== null && row.sales_total !== undefined) bits.push(`Ventes : ${performanceNumber(row.sales_total, ' F')}`);
  if(row.transactions_count !== null && row.transactions_count !== undefined) bits.push(`Transactions : ${performanceNumber(row.transactions_count)}`);
  if(row.customers_served !== null && row.customers_served !== undefined) bits.push(`Clients servis : ${performanceNumber(row.customers_served)}`);
  if(row.quality_rating !== null && row.quality_rating !== undefined) bits.push(`Qualité : ${performanceNumber(row.quality_rating)}`);
  return bits.length ? bits.join(' · ') : 'Indicateurs détaillés non renseignés';
}

function renderPerformanceResults(rows, rankingId, filesId, options={}){
  const rankingBox = document.getElementById(rankingId);
  const filesBox = document.getElementById(filesId);
  if(!rankingBox || !filesBox) return;

  if(!rows.length){
    rankingBox.innerHTML = '<div class="empty">Aucun classement enregistré pour cette période et ce périmètre. Les données historiques sont conservées ; aucun résultat fictif n’est affiché.</div>';
    filesBox.innerHTML = '<div class="empty">Aucun dossier de performance disponible pour les critères sélectionnés.</div>';
    return;
  }

  const groups = new Map();
  rows.forEach(row => {
    const key = `${row.domain || ''}::${performancePositionLabel(row)}`;
    if(!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  });

  rankingBox.innerHTML = [...groups.entries()].map(([key, group]) => {
    const [domain] = key.split('::');
    group.sort((a,b) => (a.rank ?? 999999) - (b.rank ?? 999999));
    return `<section class="performance-ranking-group" style="margin:12px 0;padding:12px;border:1px solid var(--line,#e5e7eb);border-radius:12px">
      <h4 style="margin:0 0 8px">${escapeHtml(performanceDomainLabel(domain))} — ${escapeHtml(performancePositionLabel(group[0]))}</h4>
      ${group.map(row => `<div class="list-item" style="gap:10px">
        <span class="ic" style="font-weight:800">#${row.rank == null ? '—' : escapeHtml(row.rank)}</span>
        <div class="info"><div class="t">${escapeHtml(row.staff_name || 'Employé')}</div><div class="s">${escapeHtml(performanceMetricSummary(row))}</div></div>
        <strong class="amt">${row.score == null ? '—' : escapeHtml(performanceNumber(row.score))}</strong>
      </div>`).join('')}
    </section>`;
  }).join('');

  filesBox.innerHTML = rows.map(row => `<article class="list-item" style="align-items:flex-start">
    <span class="ic">👤</span>
    <div class="info">
      <div class="t">${escapeHtml(row.staff_name || 'Employé')}</div>
      <div class="s">${escapeHtml(performanceDomainLabel(row.domain))} · ${escapeHtml(performancePositionLabel(row))} · Rang ${row.rank == null ? '—' : escapeHtml(row.rank)}</div>
      <div class="s">${escapeHtml(performanceMetricSummary(row))}</div>
      ${row.score == null ? '' : `<div class="s">Indicateur de classement enregistré : ${escapeHtml(performanceNumber(row.score))}</div>`}
    </div>
  </article>`).join('');
}

function bindPerformanceFilters(){
  const bindings = [
    ['gerPerfPeriod','change',loadGerantPerformance],
    ['gerPerfDomain','change',loadGerantPerformance],
    ['gerPerfDate','change',loadGerantPerformance],
    ['gerPerfPosition','change',() => renderPerformanceResults(
      filterGerantPerformanceRows(performanceCache.gerant),
      'gerPerformanceRankingList','gerPerformanceStaffFiles'
    )],
    ['supPerfPeriod','change',loadSupervisorPerformance],
    ['supPerfDate','change',loadSupervisorPerformance]
  ];
  bindings.forEach(([id,event,callback]) => {
    const el = document.getElementById(id);
    if(el && !el.dataset.performanceBound){
      el.addEventListener(event, callback);
      el.dataset.performanceBound = '1';
    }
  });
}

function filterGerantPerformanceRows(rows){
  const position = document.getElementById('gerPerfPosition')?.value || '';
  return position ? rows.filter(row => performancePositionLabel(row) === position) : rows;
}

async function fetchPerformanceRankings({periodId, dateId, domainId, cacheKey, rankingId, filesId, staffCountId, rankingCountId, periodLabelId, updatedAtId}){
  const period = document.getElementById(periodId)?.value || 'monthly';
  const dateValue = document.getElementById(dateId)?.value || todayDate();
  const domain = domainId ? (document.getElementById(domainId)?.value || null) : null;
  const rankingBox = document.getElementById(rankingId);
  const filesBox = document.getElementById(filesId);

  if(rankingBox) rankingBox.innerHTML = '<div class="empty">Chargement des classements sécurisés…</div>';
  if(filesBox) filesBox.innerHTML = '<div class="empty">Chargement…</div>';

  if(!profileInfo.station_id){
    const message = 'Aucune station_id n’est associée à votre profil. Le classement ne peut pas être demandé sans identifiant fiable de station. Faites vérifier le rattachement du profil à la station.';
    if(rankingBox) rankingBox.innerHTML = `<div class="empty">${escapeHtml(message)}</div>`;
    if(filesBox) filesBox.innerHTML = '<div class="empty">Dossier indisponible tant que le rattachement station n’est pas configuré.</div>';
    return [];
  }

  try{
    const { data, error } = await sb.rpc('get_performance_rankings', {
      p_station_id: profileInfo.station_id,
      p_domain: domain,
      p_period: period,
      p_period_date: dateValue
    });
    if(error) throw error;

    const rows = Array.isArray(data) ? data : [];
    performanceCache[cacheKey] = rows;

    if(staffCountId) {
      const count = new Set(rows.map(row => row.staff_id).filter(Boolean)).size;
      const el = document.getElementById(staffCountId);
      if(el) el.textContent = count;
    }
    if(rankingCountId) {
      const el = document.getElementById(rankingCountId);
      if(el) el.textContent = rows.length;
    }
    if(periodLabelId) {
      const el = document.getElementById(periodLabelId);
      if(el) el.textContent = performancePeriodLabel(period, dateValue);
    }
    if(updatedAtId) {
      const el = document.getElementById(updatedAtId);
      if(el) el.textContent = new Date().toLocaleTimeString('fr-FR', {hour:'2-digit',minute:'2-digit'});
    }
    return rows;
  }catch(error){
    console.error('Lecture des performances impossible :', error);
    const message = `Impossible de charger les performances : ${error.message || 'erreur inconnue'}. Vérifiez les droits de lecture et la disponibilité de la fonction sécurisée.`;
    if(rankingBox) rankingBox.innerHTML = `<div class="empty">${escapeHtml(message)}</div>`;
    if(filesBox) filesBox.innerHTML = '<div class="empty">Les dossiers individuels sont indisponibles pour le moment.</div>';
    return [];
  }
}

async function loadGerantPerformance(){
  bindPerformanceFilters();
  const rows = await fetchPerformanceRankings({
    periodId:'gerPerfPeriod', dateId:'gerPerfDate', domainId:'gerPerfDomain',
    cacheKey:'gerant', rankingId:'gerPerformanceRankingList',
    filesId:'gerPerformanceStaffFiles', staffCountId:'gerPerfStaffCount',
    rankingCountId:'gerPerfRankingCount', periodLabelId:'gerPerfPeriodLabel',
    updatedAtId:'gerPerfUpdatedAt'
  });
  const positionSelect = document.getElementById('gerPerfPosition');
  if(positionSelect){
    const current = positionSelect.value;
    const positions = [...new Set(rows.map(performancePositionLabel).filter(Boolean))].sort();
    positionSelect.innerHTML = '<option value="">Tous les postes équivalents</option>' +
      positions.map(position => `<option value="${escapeHtml(position)}">${escapeHtml(position)}</option>`).join('');
    if(positions.includes(current)) positionSelect.value = current;
  }
  renderPerformanceResults(filterGerantPerformanceRows(rows),'gerPerformanceRankingList','gerPerformanceStaffFiles');
}

async function loadSupervisorPerformance(){
  bindPerformanceFilters();
  const rows = await fetchPerformanceRankings({
    periodId:'supPerfPeriod', dateId:'supPerfDate', domainId:null,
    cacheKey:'supervisor', rankingId:'supPerformanceRankingList',
    filesId:'supPerformanceStaffFiles'
  });
  renderPerformanceResults(rows,'supPerformanceRankingList','supPerformanceStaffFiles');
}

// Initialisation des dates des deux vues, sans écraser un choix déjà saisi.
function initPerformanceDates(){
  ['gerPerfDate','supPerfDate'].forEach(id => {
    const el = document.getElementById(id);
    if(el && !el.value) el.value = todayDate();
  });
  bindPerformanceFilters();
}


async function initGerant(){
  initPerformanceDates();
  hideAllRoots();
  const root = document.getElementById('gerantRoot');
  if(root) root.classList.remove('hidden');
  if(typeof setGerantPanel === 'function') setGerantPanel('dashboard');

  const setupCard = document.getElementById('gerStationSetupCard');
  const mainContent = document.getElementById('gerMainContent');

  if(!profileInfo.station_name){
    if(setupCard) setupCard.classList.remove('hidden');
    if(mainContent) mainContent.classList.add('hidden');
    return;
  }

  if(setupCard) setupCard.classList.add('hidden');
  if(mainContent) mainContent.classList.remove('hidden');

  document.getElementById('gerStationName').textContent = profileInfo.station_name;
  document.getElementById('gerStationLine').textContent = 'Gérant — ' + profileInfo.station_name;

  const label = document.getElementById('gerStaffStationLabel');
  if(label) label.textContent = profileInfo.station_name;

  const qrImg = document.getElementById('stationQrImg');
  if(qrImg){
    qrImg.src = 'https://api.qrserver.com/v1/create-qr-code/?size=260x260&data=' + encodeURIComponent(profileInfo.station_name);
  }

  document.getElementById('staffAddMsg').textContent = '';

  // La config de station (prix, quarts) doit être chargée avant tout calcul
  await loadStationConfig(profileInfo.station_name);

  await loadGerantDashboard();
  await renderStaffListManage();
  await renderQuartsConfigForm();

  const depDate = document.getElementById('depouillementDate');
  if(depDate && !depDate.value) depDate.value = todayDate();
  const repDate = document.getElementById('reportDate');
  if(repDate && !repDate.value) repDate.value = todayDate();
  await loadDepouillement();
  await loadIncidents();
}

async function saveGerantStation(){
  const val = document.getElementById('gerStationInput').value.trim();
  const msg = document.getElementById('gerStationSetupMsg');

  if(!val){
    msg.textContent = 'Indiquez le nom de la station.';
    msg.style.color = 'var(--bad)';
    return;
  }

  try{
    const { error } = await sb.from('profiles').upsert({ id: currentUser.id, station_name: val, role: 'gerant' });
    if(error) throw error;

    profileInfo.station_name = val;
    await initGerant();
  }catch(e){
    msg.textContent = 'Erreur : ' + e.message;
    msg.style.color = 'var(--bad)';
  }
}

// ---------- Configuration des quarts de travail ----------

// ============================================================
// DÉPOUILLEMENT — tableau central des versements de la station
// ============================================================

let depouillementCache = []; // [{pompisteId, pompisteName, shiftDate, versement}]
let depouillementStationPompistes = [];

function originLabel(origin){
  return {
    'pompiste': 'Pompiste',
    'gerant': 'Ajouté par le gérant',
    'superviseur': 'Ajouté par le superviseur',
    'chef-de-piste': 'Ajouté par le chef de piste'
  }[origin] || 'Pompiste';
}

function currentUserOrigin(){
  const r = String(profileInfo.role || '').toLowerCase();
  if(r === 'gerant' || r === 'gérant') return 'gerant';
  if(r === 'superviseur') return 'superviseur';
  return 'chef-de-piste';
}

async function loadDepouillement(){
  const dateInput = document.getElementById('depouillementDate');
  if(dateInput && !dateInput.value) dateInput.value = todayDate();
  const dateStr = dateInput?.value || todayDate();

  const listBox = document.getElementById('depouillementList');
  if(listBox) listBox.innerHTML = '<div class="empty">Chargement…</div>';

  try{
    const { data: pompistes, error } = await sb.from('profiles')
      .select('id,full_name')
      .eq('station_name', profileInfo.station_name)
      .eq('role', 'pompiste');

    if(error) throw error;

    depouillementStationPompistes = pompistes || [];

    const select = document.getElementById('coffreProfileSelect');
    if(select){
      select.innerHTML = depouillementStationPompistes.map(p => `<option value="${p.id}">${escapeHtml(p.full_name || 'Sans nom')}</option>`).join('') || '<option value="">Aucun pompiste</option>';
    }

    depouillementCache = [];

    for(const p of depouillementStationPompistes){
      const { data: row } = await sb.from('shifts').select('data').eq('user_id', p.id).eq('shift_date', dateStr).maybeSingle();
      if(!row || !row.data) continue;

      (row.data.versements || []).forEach(v => {
        depouillementCache.push({ pompisteId: p.id, pompisteName: p.full_name || 'Sans nom', shiftDate: dateStr, versement: v });
      });
    }

    renderDepouillementStats();
    renderDepouillementList();
  }catch(e){
    if(listBox) listBox.innerHTML = '<div class="empty">Erreur : ' + escapeHtml(e.message) + '</div>';
  }
}

function renderDepouillementStats(){
  const box = document.getElementById('depouillementStats');
  if(!box) return;

  const total = depouillementCache.length;
  const verifies = depouillementCache.filter(e => e.versement.verified).length;
  const nonVerifies = total - verifies;
  const anomalies = depouillementCache.filter(e => e.versement.verified && num(e.versement.ecart) !== 0).length;

  const montantDeclare = depouillementCache.reduce((s, e) => s + num(e.versement.montant), 0);
  const montantVerifie = depouillementCache.filter(e => e.versement.verified).reduce((s, e) => s + num(e.versement.montantReel ?? e.versement.montant), 0);
  const ecartTotal = depouillementCache.filter(e => e.versement.verified).reduce((s, e) => s + num(e.versement.ecart || 0), 0);

  box.innerHTML = `
    <div class="row"><span>Versements</span><span>${total}</span></div>
    <div class="row"><span>Vérifiés</span><span>${verifies}</span></div>
    <div class="row"><span>Non vérifiés</span><span>${nonVerifies}</span></div>
    <div class="row"><span>Anomalies</span><span>${anomalies}</span></div>
    <div class="row total"><span>Montant déclaré</span><span>${fmt(montantDeclare)} F</span></div>
    <div class="row total"><span>Montant vérifié</span><span>${fmt(montantVerifie)} F</span></div>
    <div class="row total"><span>Écart cumulé</span><span style="color:${ecartTotal < 0 ? 'var(--bad)' : 'var(--good)'}">${ecartTotal > 0 ? '+' : ''}${fmt(ecartTotal)} F</span></div>
  `;
}

function renderDepouillementList(){
  const box = document.getElementById('depouillementList');
  if(!box) return;

  if(!depouillementCache.length){
    box.innerHTML = '<div class="empty">Aucun versement pour cette date</div>';
    return;
  }

  box.innerHTML = depouillementCache.map((entry, idx) => {
    const v = entry.versement;
    const type = VTYPES.find(t => t.key === v.type);

    let statutBadge = '<span class="badge" style="color:var(--muted)">⏳ Non vérifié</span>';
    if(v.verified){
      statutBadge = num(v.ecart) === 0
        ? '<span class="badge good">✓ Conforme</span>'
        : `<span class="badge" style="color:${num(v.ecart) < 0 ? 'var(--bad)' : 'var(--amber)'}">${num(v.ecart) < 0 ? '⚠ Manquant' : '⚠ Excédent'} ${num(v.ecart) > 0 ? '+' : ''}${fmt(v.ecart)} F</span>`;
    }

    const origin = v.origin && v.origin !== 'pompiste'
      ? `<div class="s" style="color:var(--amber)">${escapeHtml(originLabel(v.origin))}</div>` : '';

    return `
      <div class="list-item">
        <span class="ic">${type ? type.ic : '💰'}</span>
        <div class="info">
          <div class="t">${escapeHtml(entry.pompisteName)} — ${escapeHtml(type ? type.label : v.type)}</div>
          <div class="s">${escapeHtml(v.time || '')}${v.reference ? ' · Réf. ' + escapeHtml(v.reference) : ''}</div>
          ${origin}
          <div class="s">${statutBadge}</div>
        </div>
        <span class="amt">${fmt(v.montant)} F</span>
        ${!v.verified ? `<button class="del" style="color:var(--good)" onclick="toggleVerifyVersement(${idx})" title="Marquer conforme">✓</button>` : ''}
        <button class="del" style="color:var(--amber)" onclick="correctVersement(${idx})" title="Corriger le montant">✏️</button>
      </div>
    `;
  }).join('');
}

async function persistDepouillementEntry(entry){
  try{
    const { data: row, error: readErr } = await sb.from('shifts').select('data').eq('user_id', entry.pompisteId).eq('shift_date', entry.shiftDate).maybeSingle();
    if(readErr || !row) throw new Error('Service introuvable.');

    const versements = row.data.versements || [];
    const i = versements.findIndex(v => v.id === entry.versement.id);
    if(i === -1) throw new Error('Versement introuvable.');

    versements[i] = entry.versement;
    const updatedData = { ...row.data, versements };

    const { error: updateErr } = await sb.from('shifts').update({ data: updatedData, updated_at: new Date().toISOString() }).eq('user_id', entry.pompisteId).eq('shift_date', entry.shiftDate);
    if(updateErr) throw updateErr;

    return true;
  }catch(e){
    alert('Erreur : ' + e.message);
    return false;
  }
}

async function toggleVerifyVersement(idx){
  const entry = depouillementCache[idx];
  if(!entry) return;

  entry.versement.verified = true;
  entry.versement.montantReel = entry.versement.montant;
  entry.versement.ecart = 0;
  entry.versement.verifiedBy = profileInfo.full_name || 'Responsable';
  entry.versement.verifiedAt = new Date().toISOString();

  const ok = await persistDepouillementEntry(entry);
  if(ok){
    renderDepouillementStats();
    renderDepouillementList();
  }
}

async function correctVersement(idx){
  const entry = depouillementCache[idx];
  if(!entry) return;

  const montantReelStr = prompt('Montant réellement compté (FCFA) :', entry.versement.montant);
  if(montantReelStr === null) return;

  const montantReel = num(montantReelStr);
  const ecart = montantReel - num(entry.versement.montant);

  let motif = '';
  if(ecart !== 0){
    motif = prompt('Motif de l\'écart (obligatoire) :') || '';
    if(!motif.trim()){ alert('Un motif est obligatoire en cas d\'écart.'); return; }
  }

  entry.versement.montantDeclareInitial = entry.versement.montantDeclareInitial ?? entry.versement.montant;
  entry.versement.montantReel = montantReel;
  entry.versement.ecart = ecart;
  entry.versement.motifEcart = motif;
  entry.versement.verified = true;
  entry.versement.verifiedBy = profileInfo.full_name || 'Responsable';
  entry.versement.verifiedAt = new Date().toISOString();

  const ok = await persistDepouillementEntry(entry);
  if(ok){
    renderDepouillementStats();
    renderDepouillementList();
  }
}

async function addCoffreVersement(){
  const pompisteId = document.getElementById('coffreProfileSelect').value;
  const type = document.getElementById('coffreType').value;
  const montant = num(document.getElementById('coffreMontant').value);
  const reference = document.getElementById('coffreReference').value.trim();
  const observation = document.getElementById('coffreObservation').value.trim();
  const dateStr = document.getElementById('depouillementDate')?.value || todayDate();
  const msg = document.getElementById('coffreMsg');

  if(!pompisteId){ alert('Choisissez un pompiste.'); return; }
  if(montant <= 0){ alert('Indiquez un montant valide.'); return; }

  // Protection anti-doublon simple : même pompiste, même montant, même type, même jour
  const duplicate = depouillementCache.find(e =>
    e.pompisteId === pompisteId && e.versement.type === type && num(e.versement.montant) === montant
  );

  if(duplicate && !confirm('Un versement similaire existe déjà pour ce pompiste ce jour-là (même montant et même type). Ajouter quand même ?')){
    return;
  }

  try{
    const { data: row, error: readErr } = await sb.from('shifts').select('data').eq('user_id', pompisteId).eq('shift_date', dateStr).maybeSingle();
    if(readErr || !row || !row.data) throw new Error("Ce pompiste n'a pas de service enregistré à cette date.");

    const time = new Date().toLocaleTimeString('fr-FR', { hour:'2-digit', minute:'2-digit' });

    const newVersement = {
      id: uid(),
      type,
      montant,
      reference,
      note: observation,
      time,
      origin: currentUserOrigin(),
      verified: true,
      montantReel: montant,
      ecart: 0,
      verifiedBy: profileInfo.full_name || 'Responsable',
      verifiedAt: new Date().toISOString()
    };

    const versements = [...(row.data.versements || []), newVersement];
    const updatedData = { ...row.data, versements };

    const { error: updateErr } = await sb.from('shifts').update({ data: updatedData, updated_at: new Date().toISOString() }).eq('user_id', pompisteId).eq('shift_date', dateStr);
    if(updateErr) throw updateErr;

    if(msg){ msg.textContent = '✓ Versement du coffre ajouté.'; msg.style.color = 'var(--good)'; }

    document.getElementById('coffreMontant').value = '';
    document.getElementById('coffreReference').value = '';
    document.getElementById('coffreObservation').value = '';

    await loadDepouillement();
  }catch(e){
    if(msg){ msg.textContent = 'Erreur : ' + e.message; msg.style.color = 'var(--bad)'; }
  }
}

async function renderQuartsConfigForm(){
  const existing = stationConfig?.quarts_config;
  const mode = existing?.quarts?.length === 2 ? '2' : '3';

  const modeSelect = document.getElementById('quartsMode');
  if(modeSelect) modeSelect.value = mode;

  const quarts = existing?.quarts || defaultQuartsConfig(mode).quarts;
  renderQuartsFields(quarts);
}

function onQuartsModeChange(){
  const mode = document.getElementById('quartsMode').value;
  renderQuartsFields(defaultQuartsConfig(mode).quarts);
}

function renderQuartsFields(quarts){
  const box = document.getElementById('quartsFieldsBox');
  if(!box) return;

  box.innerHTML = quarts.map((q, i) => `
    <div class="fuel">
      <div class="fuel-head">🕐 <input class="input" style="font-weight:800;border:none;background:none;padding:0" id="quartLabel_${i}" value="${escapeHtml(q.label)}"></div>
      <div class="pump">
        <div><label>Heure de début</label><input class="input" type="time" id="quartStart_${i}" value="${q.start}"></div>
        <div><label>Heure de fin</label><input class="input" type="time" id="quartEnd_${i}" value="${q.end}"></div>
      </div>
    </div>
  `).join('');
}

async function saveQuartsConfig(){
  const mode = document.getElementById('quartsMode').value;
  const count = mode === '2' ? 2 : 3;

  const quarts = [];
  for(let i = 0; i < count; i++){
    const label = document.getElementById('quartLabel_' + i)?.value.trim() || ('Quart ' + (i + 1));
    const start = document.getElementById('quartStart_' + i)?.value || '00:00';
    const end = document.getElementById('quartEnd_' + i)?.value || '00:00';
    quarts.push({ id: 'q' + (i + 1), label, start, end });
  }

  stationConfig.quarts_config = { quarts };

  const ok = await persistStationConfig(profileInfo.station_name);
  const msg = document.getElementById('quartsMsg');

  if(msg){
    msg.textContent = ok ? '✓ Quarts enregistrés.' : "Échec de l'enregistrement.";
    msg.style.color = ok ? 'var(--good)' : 'var(--bad)';
  }
}

async function renderStaffListManage(){
  const box = document.getElementById('staffListManageBox');
  if(!box) return;

  box.innerHTML = '<div class="empty">Chargement…</div>';

  try{
    const { data, error } = await sb.from('profiles').select('id,full_name,role').eq('station_name', profileInfo.station_name);
    if(error) throw error;

    const staff = data || [];

    if(!staff.length){
      box.innerHTML = '<div class="empty">Aucun personnel enregistré pour le moment</div>';
      return;
    }

    box.innerHTML = staff.map(p => `
      <div class="list-item">
        <span class="ic">👤</span>
        <div class="info">
          <div class="t">${escapeHtml(p.full_name || 'Sans nom')}</div>
          <div class="s">${staffRoleLabel(p.role)}</div>
        </div>
        <button class="del" onclick="resetStaffPin('${p.id}','${escapeHtml(p.full_name || 'Sans nom').replace(/'/g,"\\'")}')" style="color:var(--amber);font-size:11px;white-space:nowrap">🔑 Réinitialiser</button>
      </div>
    `).join('');
  }catch(e){
    box.innerHTML = '<div class="empty">Erreur : ' + escapeHtml(e.message) + '</div>';
  }
}

async function resetStaffPin(profileId, profileName){
  const pin = prompt('Nouveau code PIN pour ' + profileName + ' (4 chiffres) :');
  if(!pin) return;

  if(!/^\d{4}$/.test(pin.trim())){
    alert('Le code PIN doit contenir exactement 4 chiffres.');
    return;
  }

  try{
    const { data: sessionData } = await sb.auth.getSession();
    const token = sessionData?.session?.access_token;
    if(!token) throw new Error('Session expirée, reconnectez-vous.');

    const res = await fetch(SUPABASE_URL + '/functions/v1/reset-pin', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + token,
        'apikey': SUPABASE_ANON_KEY
      },
      body: JSON.stringify({ targetUserId: profileId, newPin: pin.trim() })
    });

    const json = await res.json();
    if(!res.ok) throw new Error(json.error || 'Erreur inconnue.');

    alert('✓ PIN réinitialisé pour ' + profileName + '. Communiquez-lui le nouveau code.');
  }catch(e){
    alert("Échec de la réinitialisation : " + e.message);
  }
}

async function addStaffMember(){
  const name = document.getElementById('staffAddName').value.trim();
  const role = document.getElementById('staffAddRole').value;
  const pin = document.getElementById('staffAddPin').value.trim();
  const msg = document.getElementById('staffAddMsg');

  if(!name){ alert('Indiquez le nom du membre du personnel.'); return; }
  if(!/^\d{4}$/.test(pin)){ alert('Le code PIN doit contenir exactement 4 chiffres.'); return; }

  msg.textContent = 'Création en cours…';
  msg.style.color = 'var(--muted)';

  const fakeEmail = `${nameSlug(name)}.${stationSlug(profileInfo.station_name)}.${Date.now().toString(36).slice(-4)}@mastation-interne.app`;

  try{
    const tempClient = makeTempAuthClient();

    const { data, error } = await tempClient.auth.signUp({
      email: fakeEmail,
      password: derivePinPassword(pin),
      options: { data: { full_name: name, role } }
    });

    if(error) throw error;
    if(!data.user) throw new Error("Le compte n'a pas pu être créé (confirmation email probablement activée sur le projet Supabase — désactivez-la dans Authentication > Settings).");

    const { error: profErr } = await sb.from('profiles').upsert({
      id: data.user.id,
      full_name: name,
      email: fakeEmail,
      station_name: profileInfo.station_name,
      role
    });

    if(profErr) throw profErr;

    msg.textContent = '✓ ' + name + ' ajouté(e) au personnel.';
    msg.style.color = 'var(--good)';

    document.getElementById('staffAddName').value = '';
    document.getElementById('staffAddPin').value = '';

    await renderStaffListManage();
  }catch(e){
    msg.textContent = 'Erreur : ' + e.message;
    msg.style.color = 'var(--bad)';
  }
}

async function openSupervisorPrices(){
  if(!profileInfo.station_name){
    alert('Configurez d\'abord le nom de votre station.');
    return;
  }

  await loadStationConfig(profileInfo.station_name);

  const label = document.getElementById('supPricesStationLabel');
  if(label) label.textContent = profileInfo.station_name;

  renderSupPricesForm();
  showSupStage('prices');
}

function renderSupPricesForm(){
  const fp = stationConfig.fuel_prices;
  document.getElementById('supPriceSuper').value = fp.super || '';
  document.getElementById('supPriceGazole').value = fp.gazole || '';
  document.getElementById('supPricePetrole').value = fp.petrole || '';

  const gasFieldMap = { '6kg':'supGas6kg', '12.5kg':'supGas125kg', '35kg':'supGas35kg' };

  GAS_TYPES.forEach(type => {
    const prefix = gasFieldMap[type];
    const prices = stationConfig.gas_prices[type] || { recharge:0, bouteilleVide:0 };

    document.getElementById(prefix + 'Recharge').value = prices.recharge || '';
    document.getElementById(prefix + 'Bouteille').value = prices.bouteilleVide || '';
    updateSupGasConsigneDisplay(type, prefix);

    document.getElementById(prefix + 'Recharge').oninput = () => updateSupGasConsigneDisplay(type, prefix);
    document.getElementById(prefix + 'Bouteille').oninput = () => updateSupGasConsigneDisplay(type, prefix);
  });

  renderStationProductsList();
}

function updateSupGasConsigneDisplay(type, prefix){
  const recharge = num(document.getElementById(prefix + 'Recharge').value);
  const bouteille = num(document.getElementById(prefix + 'Bouteille').value);
  const el = document.getElementById(prefix + 'Consigne');
  if(el) el.textContent = fmt(recharge + bouteille) + ' F';
}

async function saveSupFuelPrices(){
  stationConfig.fuel_prices = {
    super: num(document.getElementById('supPriceSuper').value),
    gazole: num(document.getElementById('supPriceGazole').value),
    petrole: num(document.getElementById('supPricePetrole').value)
  };

  const ok = await persistStationConfig(profileInfo.station_name);
  const msg = document.getElementById('supFuelPricesMsg');

  if(msg){
    msg.textContent = ok ? '✓ Prix carburants enregistrés.' : "Échec de l'enregistrement.";
    msg.style.color = ok ? 'var(--good)' : 'var(--bad)';
  }
}

async function saveSupGasPrices(){
  const gasFieldMap = { '6kg':'supGas6kg', '12.5kg':'supGas125kg', '35kg':'supGas35kg' };

  GAS_TYPES.forEach(type => {
    const prefix = gasFieldMap[type];
    stationConfig.gas_prices[type] = {
      recharge: num(document.getElementById(prefix + 'Recharge').value),
      bouteilleVide: num(document.getElementById(prefix + 'Bouteille').value)
    };
  });

  const ok = await persistStationConfig(profileInfo.station_name);
  const msg = document.getElementById('supGasPricesMsg');

  if(msg){
    msg.textContent = ok ? '✓ Prix gaz enregistrés.' : "Échec de l'enregistrement.";
    msg.style.color = ok ? 'var(--good)' : 'var(--bad)';
  }
}

// ---------- Catalogue boutique (géré uniquement par le superviseur) ----------

let currentEditStationProdId = null;

function renderStationProductsList(){
  const box = document.getElementById('supProdList');
  if(!box) return;

  const products = stationConfig.boutique_products || [];

  box.innerHTML = products.map(p => `
    <div class="list-item">
      <span class="ic">📦</span>
      <div class="info"><div class="t">${escapeHtml(p.name)}</div><div class="s">${fmt(p.price)} FCFA / unité</div></div>
      <button class="del" onclick="editStationProduct('${p.id}')" style="color:var(--amber)">✎</button>
      <button class="del" onclick="removeStationProduct('${p.id}')">✕</button>
    </div>
  `).join('') || '<div class="empty">Aucun produit enregistré — ajoutez-en un ci-dessus</div>';
}

async function addStationProduct(){
  const name = document.getElementById('supProdName').value.trim();
  const price = num(document.getElementById('supProdPrice').value);

  if(!name){ alert('Indiquez le nom du produit.'); return; }
  if(price <= 0){ alert('Indiquez un prix.'); return; }

  if(currentEditStationProdId){
    const p = stationConfig.boutique_products.find(p => p.id === currentEditStationProdId);
    if(p){ p.name = name; p.price = price; }
    cancelEditStationProduct();
  }else{
    stationConfig.boutique_products.push({ id: uid(), name, price });
    document.getElementById('supProdName').value = '';
    document.getElementById('supProdPrice').value = '';
  }

  renderStationProductsList();
  await persistStationConfig(profileInfo.station_name);
}

function editStationProduct(id){
  const p = stationConfig.boutique_products.find(p => p.id === id);
  if(!p) return;

  currentEditStationProdId = id;
  document.getElementById('supProdName').value = p.name;
  document.getElementById('supProdPrice').value = p.price;
  document.getElementById('supAddProdBtn').textContent = '✓ Enregistrer la modification';
  document.getElementById('supCancelProdEditBtn').classList.remove('hidden');
}

function cancelEditStationProduct(){
  currentEditStationProdId = null;
  document.getElementById('supProdName').value = '';
  document.getElementById('supProdPrice').value = '';
  document.getElementById('supAddProdBtn').textContent = '+ Ajouter au catalogue';
  document.getElementById('supCancelProdEditBtn').classList.add('hidden');
}

async function removeStationProduct(id){
  if(!confirm('Supprimer ce produit du catalogue ?')) return;

  stationConfig.boutique_products = stationConfig.boutique_products.filter(p => p.id !== id);
  renderStationProductsList();
  await persistStationConfig(profileInfo.station_name);
}

function yesterdayDate(){
  const d = new Date();
  d.setDate(d.getDate() - 1);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Cherche le service "actuel" d'un pompiste en tenant compte du quart de nuit :
// un service ouvert hier peut toujours être en cours si le quart traverse minuit.
async function findCurrentShiftForUser(userId){
  const dates = [todayDate(), yesterdayDate()];

  const { data, error } = await sb.from('shifts').select('shift_date,data').eq('user_id', userId).in('shift_date', dates);
  if(error || !data || !data.length) return null;

  const open = data.find(r => r.data && r.data.status === 'open');
  if(open) return open;

  return data.slice().sort((a, b) => b.shift_date.localeCompare(a.shift_date))[0];
}

async function loadSupervisorPompistes(){
  const box = document.getElementById('supPompisteList');
  box.innerHTML = '<div class="empty">Chargement…</div>';

  try{
    const { data: pompistes, error } = await sb.from('profiles')
      .select('id,full_name')
      .eq('station_name', profileInfo.station_name)
      .eq('role', 'pompiste');

    if(error) throw error;

    if(!pompistes || !pompistes.length){
      box.innerHTML = '<div class="empty">Aucun pompiste trouvé pour cette station pour l\u2019instant.</div>';
      return;
    }

    const rows = [];

    for(const p of pompistes){
      const shift = await findCurrentShiftForUser(p.id);
      rows.push({ profile: p, shift: shift ? shift.data : null });
    }

    box.innerHTML = rows.map(r => {
      const st = r.shift ? r.shift.status : 'none';
      const label = st === 'open' ? 'Poste ouvert' : st === 'validated' ? '✓ Service validé' : st === 'closed' ? 'Clôturé — à valider' : 'Pas encore commencé';
      const dotClass = st === 'open' ? 'open' : (st === 'closed' || st === 'validated') ? 'closed' : 'none';

      let ecartTxt = '';
      if(st === 'closed' || st === 'validated'){
        const t = shiftTotals(r.shift);
        ecartTxt = ` · ${t.ecart > 0 ? '+' : ''}${fmt(t.ecart)} F`;
      }

      const safeName = escapeHtml(r.profile.full_name || 'Sans nom').replace(/'/g, "\\'");

      return `
        <div class="hist-item" style="cursor:default">
          <div class="hd" onclick="openSupervisorDetail('${r.profile.id}')" style="cursor:pointer;flex:1">
            <div class="date">${escapeHtml(r.profile.full_name || 'Sans nom')}</div>
            <div class="sub"><span class="status-dot ${dotClass}" style="display:inline-block;margin-right:4px"></span>${label}${ecartTxt}</div>
          </div>
          <button class="del" onclick="openSupervisorHistory('${r.profile.id}','${safeName}')" style="font-size:11px;white-space:nowrap;color:var(--amber)">📅 Historique</button>
        </div>
      `;
    }).join('');
  }catch(e){
    box.innerHTML = '<div class="empty">Erreur de chargement : ' + escapeHtml(e.message) + '</div>';
  }
}

async function openSupervisorDetail(pompisteId){
  const shift = await findCurrentShiftForUser(pompisteId);
  const { data: profRow } = await sb.from('profiles').select('full_name').eq('id', pompisteId).maybeSingle();

  if(!shift || !shift.data || shift.data.status === 'none'){
    alert("Ce pompiste n'a pas encore ouvert son poste aujourd'hui.");
    return;
  }

  renderSupervisorDay(profRow?.full_name || '—', shift.data, new Date().toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long' }), pompisteId, shift.shift_date);

  document.getElementById('supDetailBackLink').setAttribute('onclick', "showSupStage('list')");
  document.getElementById('supDetailBackLink').textContent = '← Retour à la liste';

  showSupStage('detail');
}

let supHistoryCache = [];

let currentHistoryPompisteId = null;
let currentHistoryPompisteName = '';

async function openSupervisorHistory(pompisteId, pompisteName){
  currentHistoryPompisteId = pompisteId;
  document.getElementById('supHistoryTitle').textContent = 'Historique — ' + pompisteName;

  const box = document.getElementById('supHistoryList');
  box.innerHTML = '<div class="empty">Chargement…</div>';

  showSupStage('history');

  try{
    const { data, error } = await sb.from('shifts')
      .select('shift_date,data')
      .eq('user_id', pompisteId)
      .order('shift_date', { ascending:false })
      .limit(90);

    if(error) throw error;

    supHistoryCache = (data || []).filter(r => r.data && (r.data.status === 'closed' || r.data.status === 'validated'));

    currentHistoryPompisteName = pompisteName;

    const quartSelect = document.getElementById('supHistoryQuartFilter');
    if(quartSelect){
      const quarts = [...new Set(supHistoryCache.map(r => r.data.quartLabel).filter(Boolean))];
      quartSelect.innerHTML = '<option value="">Tous les quarts</option>' + quarts.map(q => `<option value="${escapeHtml(q)}">${escapeHtml(q)}</option>`).join('');
    }

    renderSupHistoryList();
  }catch(e){
    box.innerHTML = '<div class="empty">Erreur de chargement : ' + escapeHtml(e.message) + '</div>';
  }
}

function renderSupHistoryList(){
  const box = document.getElementById('supHistoryList');
  if(!box) return;

  if(!supHistoryCache.length){
    box.innerHTML = '<div class="empty">Aucune journée clôturée pour ce pompiste.</div>';
    return;
  }

  const quartFilter = document.getElementById('supHistoryQuartFilter')?.value || '';
  const filtered = quartFilter ? supHistoryCache.filter(r => r.data.quartLabel === quartFilter) : supHistoryCache;

  if(!filtered.length){
    box.innerHTML = '<div class="empty">Aucune journée pour ce quart</div>';
    return;
  }

  box.innerHTML = filtered.map(r => {
    const t = shiftTotals(r.data);
    const d = new Date(r.shift_date + 'T00:00:00');
    const safeName = (currentHistoryPompisteName || '').replace(/'/g, "\\'");

    return `
      <div class="hist-item" onclick="openSupervisorDayDetail('${r.shift_date}','${safeName}')">
        <div class="hd">
          <div class="date">${d.toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long' })}${r.data.quartLabel ? ' · ' + escapeHtml(r.data.quartLabel) : ''}</div>
          <div class="sub">Vendu ${fmt(t.totalCA)} F · Reçu ${fmt(t.totalRecu)} F</div>
        </div>
        <div class="he ${t.ecart < 0 ? 'bad' : 'good'}">${t.ecart > 0 ? '+' : ''}${fmt(t.ecart)}</div>
      </div>
    `;
  }).join('');
}

function openSupervisorDayDetail(dateStr, pompisteName){
  const row = supHistoryCache.find(r => r.shift_date === dateStr);
  if(!row) return;

  const dObj = new Date(dateStr + 'T00:00:00');

  renderSupervisorDay(pompisteName, row.data, dObj.toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long', year:'numeric' }), currentHistoryPompisteId, dateStr);

  document.getElementById('supDetailBackLink').setAttribute('onclick', "showSupStage('history')");
  document.getElementById('supDetailBackLink').textContent = '← Retour à l\u2019historique';

  showSupStage('detail');
}

function renderSupervisorDay(pompisteName, d, dateLabel, pompisteId, dateStr){
  const t = shiftTotals(d);
  const ok = t.ecart >= 0;

  const statutLabel = d.status === 'validated'
    ? `✓ Validé${d.validatedBy ? ' par ' + escapeHtml(d.validatedBy) : ''}`
    : d.status === 'closed' ? 'Clôturé — en attente de validation' : 'En cours';

  const statutColor = d.status === 'validated' ? 'var(--good)' : d.status === 'closed' ? 'var(--amber)' : 'var(--muted)';

  document.getElementById('supDetailInfoBox').innerHTML = `
    <div class="summary-line"><span>Pompiste</span><span class="v">${escapeHtml(pompisteName || '—')}</span></div>
    <div class="summary-line"><span>Poste / Îlot</span><span class="v">${escapeHtml(d.posteNumber || '—')} / ${escapeHtml(d.ilotNumber || '—')}</span></div>
    ${d.quartLabel ? `<div class="summary-line"><span>Quart</span><span class="v">${escapeHtml(d.quartLabel)}</span></div>` : ''}
    <div class="summary-line"><span>Statut</span><span class="v" style="color:${statutColor}">${statutLabel}</span></div>
    <div class="summary-line"><span>Signé par</span><span class="v" style="color:var(--good)">${escapeHtml(d.signature || '—')}</span></div>
  `;

  document.getElementById('supDetailBox').innerHTML = `
    <div class="situation-box ${ok ? 'ok' : 'bad'}">
      <div class="tag">${dateLabel}</div>
      <div class="amount">${t.ecart > 0 ? '+' : ''}${fmt(t.ecart)} F</div>
      <div class="hint">Reçu (${fmt(t.totalRecu)}) + Crédits (${fmt(t.totalCredits)}) − Vendu (${fmt(t.totalCA)})</div>
    </div>
  `;

  document.getElementById('supDetailFuels').innerHTML = t.fuelSales.map(f => `
    <div class="summary-line"><span>${escapeHtml(f.label)} <span style="color:var(--muted)">— ${f.qty.toFixed(1)} L</span></span><span class="v">${fmt(f.montant)}</span></div>
  `).join('') || '<div class="empty">Aucune donnée</div>';

  document.getElementById('supDetailGaz').innerHTML = t.gazSales.map(g => `
    <div class="summary-line"><span>${escapeHtml(g.label)} <span style="color:var(--muted)">— ${g.recharges} rech. / ${g.consignes} cons.</span></span><span class="v">${fmt(g.montant)}</span></div>
  `).join('') || '<div class="empty">Aucune donnée</div>';

  document.getElementById('supDetailPay').innerHTML = VTYPES.map(v => `
    <div class="summary-line"><span>${v.ic} ${escapeHtml(v.label)}</span><span class="v">${fmt(t.pay[v.key])}</span></div>
  `).join('');

  document.getElementById('supDetailVersementsList').innerHTML = renderVersementsReadOnly(d.versements);

  document.getElementById('supDetailDepenses').innerHTML = (d.depenses || []).map(dep => `
    <div class="summary-line"><span>${escapeHtml(dep.motif)}</span><span class="v">-${fmt(dep.montant)}</span></div>
  `).join('') || '<div class="empty">Aucune dépense</div>';

  document.getElementById('supDetailCredits').innerHTML = renderClientCreditsReadOnly(d.clientCredits);

  document.getElementById('supDetailFinal').innerHTML = `
    <div class="summary-line total"><span>Vendu théorique</span><span class="v">${fmt(t.totalCA)} F</span></div>
    <div class="summary-line total"><span>Reçu total</span><span class="v">${fmt(t.totalRecu)} F</span></div>
    <div class="summary-line total"><span>Total ventes à crédit</span><span class="v">${fmt(t.totalCredits)} F</span></div>
  `;

  const validateBox = document.getElementById('supDetailValidateBox');
  if(validateBox){
    if(d.status === 'closed' && pompisteId && dateStr){
      const safeName = (pompisteName || '').replace(/'/g, "\\'");
      validateBox.innerHTML = `
        <button class="btn big-action" onclick="validateSupervisorShift('${pompisteId}','${dateStr}','${safeName}')">✓ Valider le service</button>
      `;
    }else{
      validateBox.innerHTML = '';
    }
  }

  showSupStage('detail');
}

async function validateSupervisorShift(pompisteId, dateStr, pompisteName){
  if(!confirm('Valider définitivement le service de ' + pompisteName + ' pour cette journée ?\n\nUne fois validé, le pompiste ne pourra plus le modifier directement.')) return;

  try{
    const { data: row, error: readErr } = await sb.from('shifts').select('data').eq('user_id', pompisteId).eq('shift_date', dateStr).maybeSingle();
    if(readErr || !row) throw new Error('Service introuvable.');

    const updatedData = {
      ...row.data,
      status: 'validated',
      validatedAt: new Date().toISOString(),
      validatedBy: profileInfo.full_name || 'Responsable'
    };

    const { error: updateErr } = await sb.from('shifts').update({ data: updatedData, updated_at: new Date().toISOString() }).eq('user_id', pompisteId).eq('shift_date', dateStr);
    if(updateErr) throw updateErr;

    alert('✓ Service validé.');

    const dObj = new Date(dateStr + 'T00:00:00');
    const dateLabel = dObj.toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long', year:'numeric' });

    renderSupervisorDay(pompisteName, updatedData, dateLabel, pompisteId, dateStr);
  }catch(e){
    alert("Échec de la validation : " + e.message + "\n\n(Vérifiez que la politique RLS de validation a bien été appliquée dans Supabase.)");
  }
}

// ============================================================
// ESPACE BOUTIQUE
// ============================================================

const BOU_OPTYPES = [
  { key:'depot', label:'Dépôt', ic:'⬇️' },
  { key:'retrait', label:'Retrait', ic:'⬆️' },
  { key:'vente', label:'Vente', ic:'🛒' }
];

let bouState = defaultBoutiqueState();

let currentBouOpType = 'depot';
let currentBouStage = 'ouverture';

let currentEditOpId = null;

let bouHistoryCache = [];

function defaultBoutiqueState(){
  return {
    status:'none', openedAt:null, closedAt:null,
    stationName:'', hotesseName:'', signature:'',
    fondsCaisse:'', montantCompte:'',
    retraits:[], depots:[], ventes:[]
  };
}

async function initBoutique(){
  hideAllRoots();
  const root = document.getElementById('boutiqueRoot');
  if(root) root.classList.remove('hidden');

  await loadStationOptions();
  await loadTodayBoutiqueShift();
  // Le catalogue vient de la config de station (fixée par le superviseur) — chargé
  // dès que la station de l'hôtesse est connue, via loadTodayBoutiqueShift -> routeBouStage.
}

// ---------- Catalogue produits (lecture seule pour l'hôtesse — géré par le superviseur) ----------

function renderBoutiqueCatalogue(){
  const products = (stationConfig?.boutique_products) || [];

  document.getElementById('bouProdCount').textContent = products.length ? `(${products.length})` : '';

  document.getElementById('bouProdList').innerHTML = products.map(p => `
    <div class="list-item">
      <span class="ic">📦</span>
      <div class="info"><div class="t">${escapeHtml(p.name)}</div><div class="s">${fmt(p.price)} FCFA / unité</div></div>
    </div>
  `).join('') || '<div class="empty">Aucun produit dans le catalogue — demandez au superviseur d\'en ajouter</div>';
}

// ---------- Navigation ----------

function showBouStage(stage){
  currentBouStage = stage;
  document.querySelectorAll('#boutiqueRoot .view').forEach(v => v.classList.remove('active'));
  const target = document.getElementById('view-bou-' + stage);
  if(target) target.classList.add('active');
  scrollToTop();
}

function switchBouTab(tabName){
  document.querySelectorAll('.tab[data-bou-tab]').forEach(t => t.classList.remove('active'));
  const activeTab = document.querySelector(`.tab[data-bou-tab="${tabName}"]`);
  if(activeTab) activeTab.classList.add('active');

  if(tabName === 'historique'){
    loadBoutiqueHistory();
    showBouStage('historique');
  }else if(tabName === 'catalogue'){
    renderBoutiqueCatalogue();
    showBouStage('catalogue');
  }else{
    routeBouStage();
  }
}

function routeBouStage(){
  updateBouStatusHeader();

  if(bouState.status === 'none'){
    renderBoutiqueOuverture();
    showBouStage('ouverture');
  }else if(bouState.status === 'open'){
    renderBoutiqueService();
    showBouStage('service');
  }else{
    computeAndShowBoutiqueSituation(true);
  }

  const serviceTab = document.querySelector('.tab[data-bou-tab="service"]');
  const catalogueTab = document.querySelector('.tab[data-bou-tab="catalogue"]');
  const historiqueTab = document.querySelector('.tab[data-bou-tab="historique"]');

  if(serviceTab) serviceTab.classList.add('active');
  if(catalogueTab) catalogueTab.classList.remove('active');
  if(historiqueTab) historiqueTab.classList.remove('active');
}

function updateBouStatusHeader(){
  const dot = document.getElementById('bouStatusDot');
  const txt = document.getElementById('bouStatusText');
  if(!dot || !txt) return;

  dot.className = 'status-dot ' + (bouState.status === 'open' ? 'open' : bouState.status === 'closed' ? 'closed' : 'none');

  if(bouState.status === 'open'){
    txt.textContent = 'Boutique ouverte depuis ' + (bouState.openedAt ? new Date(bouState.openedAt).toLocaleTimeString('fr-FR', { hour:'2-digit', minute:'2-digit' }) : '');
  }else if(bouState.status === 'closed'){
    txt.textContent = 'Boutique clôturée — ' + new Date().toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long' });
  }else{
    txt.textContent = 'Boutique non ouverte — ' + new Date().toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long' });
  }
}

// ---------- Persistance ----------

async function loadTodayBoutiqueShift(){
  try{
    const { data, error } = await sb.from('shifts').select('data').eq('user_id', currentUser.id).eq('shift_date', todayDate()).maybeSingle();
    if(error) throw error;

    if(data && data.data && data.data.status && data.data.status !== 'none'){
      const saved = data.data;
      const def = defaultBoutiqueState();

      bouState = Object.assign(def, saved);
      bouState.retraits = Array.isArray(saved.retraits) ? saved.retraits : [];
      bouState.depots = Array.isArray(saved.depots) ? saved.depots : [];
      bouState.ventes = Array.isArray(saved.ventes) ? saved.ventes : [];
    }else{
      bouState = defaultBoutiqueState();
    }
  }catch(e){
    console.warn('Chargement impossible :', e.message);
    bouState = defaultBoutiqueState();
  }

  await loadStationConfig(bouState.stationName || profileInfo.station_name);

  routeBouStage();
}

async function persistBoutique(){
  try{
    const { error } = await sb.from('shifts').upsert({
      user_id: currentUser.id, shift_date: todayDate(), data: bouState, updated_at: new Date().toISOString()
    }, { onConflict: 'user_id,shift_date' });

    if(error) throw error;
    return true;
  }catch(e){
    console.warn('Sauvegarde impossible :', e.message);
    return false;
  }
}

// ---------- Ouverture ----------

function renderBoutiqueOuverture(){
  const currentStation = bouState.stationName || profileInfo.station_name || '';
  const sel = document.getElementById('bouInfoStation');
  const newInput = document.getElementById('bouInfoStationNew');
  if(!sel || !newInput) return;

  sel.innerHTML = '<option value="">— Choisir une station —</option>'
    + stationOptions.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('')
    + '<option value="__new__">➕ Nouvelle station...</option>';

  if(currentStation && stationOptions.includes(currentStation)){
    sel.value = currentStation;
    newInput.classList.add('hidden');
  }else if(currentStation){
    sel.value = '__new__';
    newInput.value = currentStation;
    newInput.classList.remove('hidden');
  }else{
    newInput.classList.add('hidden');
  }

  sel.onchange = e => {
    if(e.target.value === '__new__'){
      newInput.classList.remove('hidden');
      newInput.value = '';
      newInput.focus();
      bouState.stationName = '';
    }else{
      newInput.classList.add('hidden');
      bouState.stationName = e.target.value;
    }
  };

  newInput.oninput = e => bouState.stationName = e.target.value;

  document.getElementById('bouInfoHotesse').value = bouState.hotesseName || profileInfo.full_name || '';
  document.getElementById('bouInfoHotesse').oninput = e => bouState.hotesseName = e.target.value;

  document.getElementById('bouFondsCaisse').value = bouState.fondsCaisse || '';
  document.getElementById('bouFondsCaisse').oninput = e => bouState.fondsCaisse = e.target.value;
}

async function openBoutiqueShift(){
  if(!bouState.stationName || !bouState.stationName.trim()){
    document.getElementById('bouOuvStatusMsg').textContent = 'Veuillez choisir ou saisir le nom de la station.';
    document.getElementById('bouOuvStatusMsg').style.color = 'var(--bad)';
    return;
  }

  bouState.status = 'open';
  bouState.openedAt = new Date().toISOString();

  await loadStationConfig(bouState.stationName);

  try{
    await sb.from('profiles').upsert({
      id: currentUser.id,
      full_name: bouState.hotesseName || profileInfo.full_name,
      station_name: bouState.stationName || profileInfo.station_name
    });
  }catch(e){
    console.warn('Synchronisation du profil impossible :', e.message);
  }

  const ok = await persistBoutique();
  const msg = document.getElementById('bouOuvStatusMsg');

  if(ok){
    routeBouStage();
  }else{
    msg.textContent = "Échec de l'enregistrement — vérifiez votre connexion.";
  }
}

// ---------- Journée : opérations ----------

function renderBoutiqueService(){
  renderBouOpGrid();
  renderBouOpFields();
  renderBouOpList();
}

function renderBouOpGrid(){
  document.getElementById('bouOpGrid').innerHTML = BOU_OPTYPES.map(t => `
    <div class="vtype-btn ${t.key === currentBouOpType ? 'active' : ''}" onclick="selectBouOpType('${t.key}')">
      <span class="ic">${t.ic}</span><span class="lb">${escapeHtml(t.label)}</span>
    </div>
  `).join('');
}

function selectBouOpType(key){
  currentBouOpType = key;
  renderBouOpGrid();
  renderBouOpFields();
}

function renderBouOpFields(){
  const box = document.getElementById('bouOpFields');
  const products = (stationConfig?.boutique_products) || [];

  if(currentBouOpType === 'vente'){
    if(!products.length){
      box.innerHTML = '<div class="empty">Aucun produit dans le catalogue — demandez au superviseur d\'en ajouter.</div>';
      return;
    }

    box.innerHTML = `
      <select class="note-input" id="bouVenteProduit">
        ${products.map(p => `<option value="${p.id}">${escapeHtml(p.name)} — ${fmt(p.price)} F</option>`).join('')}
      </select>
      <div class="stock-row">
        <div class="field"><span class="field-label">Quantité</span><input class="led-input" id="bouVenteQte" inputmode="numeric" value="1"></div>
        <div class="field"><span class="field-label">Total</span><input class="led-input" id="bouVenteTotal" disabled></div>
      </div>
    `;

    document.getElementById('bouVenteProduit').onchange = updateBouVenteTotal;
    document.getElementById('bouVenteQte').oninput = updateBouVenteTotal;
    updateBouVenteTotal();
  }else{
    box.innerHTML = `<input class="led-input" style="margin-bottom:10px" id="bouOpMontant" inputmode="decimal" placeholder="Montant (FCFA)">`;
  }
}

function updateBouVenteTotal(){
  const products = (stationConfig?.boutique_products) || [];
  const prodId = document.getElementById('bouVenteProduit').value;
  const prod = products.find(p => p.id === prodId);
  const qte = num(document.getElementById('bouVenteQte').value) || 0;
  document.getElementById('bouVenteTotal').value = prod ? fmt(prod.price * qte) : 0;
}

async function addBoutiqueOp(){
  const note = document.getElementById('bouOpNote').value.trim();
  const time = new Date().toLocaleTimeString('fr-FR', { hour:'2-digit', minute:'2-digit' });
  const products = (stationConfig?.boutique_products) || [];

  if(currentBouOpType === 'vente'){
    if(!products.length){ alert("Ajoutez au moins un produit au catalogue avant d'enregistrer une vente."); return; }

    const prodId = document.getElementById('bouVenteProduit').value;
    const prod = products.find(p => p.id === prodId);
    const qte = num(document.getElementById('bouVenteQte').value);

    if(!prod || qte <= 0){ alert('Choisissez un produit et une quantité valide.'); return; }

    const montant = prod.price * qte;

    if(currentEditOpId){
      const v = bouState.ventes.find(v => v.id === currentEditOpId);
      if(v){ v.productId = prod.id; v.productName = prod.name; v.prixUnitaire = prod.price; v.quantite = qte; v.montant = montant; v.note = note; }
    }else{
      bouState.ventes.push({ id: uid(), productId: prod.id, productName: prod.name, prixUnitaire: prod.price, quantite: qte, montant, note, time });
    }
  }else{
    const montant = num(document.getElementById('bouOpMontant').value);
    if(montant <= 0){ alert('Indiquez un montant.'); return; }

    const list = currentBouOpType === 'retrait' ? bouState.retraits : bouState.depots;

    if(currentEditOpId){
      const v = list.find(v => v.id === currentEditOpId);
      if(v){ v.montant = montant; v.note = note; }
    }else{
      list.push({ id: uid(), montant, note, time });
    }
  }

  cancelEditBouOp();
  renderBouOpList();
  await persistBoutique();
}

function renderBouOpList(){
  const all = [
    ...bouState.retraits.map(v => ({ ...v, kind:'retrait' })),
    ...bouState.depots.map(v => ({ ...v, kind:'depot' })),
    ...bouState.ventes.map(v => ({ ...v, kind:'vente' }))
  ].sort((a,b) => (a.time||'').localeCompare(b.time||''));

  document.getElementById('bouOpCount').textContent = all.length ? `(${all.length})` : '';

  document.getElementById('bouOpList').innerHTML = all.slice().reverse().map(v => {
    const meta = BOU_OPTYPES.find(t => t.key === v.kind);
    let title = meta.label;
    let sub = v.time || '';

    if(v.kind === 'vente'){ title = v.productName; sub += ` · ${v.quantite} × ${fmt(v.prixUnitaire)} F`; }
    if(v.note) sub += ' · ' + escapeHtml(v.note);

    const sign = v.kind === 'retrait' ? '-' : '+';

    return `
      <div class="list-item">
        <span class="ic">${meta.ic}</span>
        <div class="info"><div class="t">${escapeHtml(title)}</div><div class="s">${sub}</div></div>
        <span class="amt">${sign}${fmt(v.montant)}</span>
        <button class="del" onclick="editBouOp('${v.kind}','${v.id}')" style="color:var(--amber)">✎</button>
        <button class="del" onclick="removeBouOp('${v.kind}','${v.id}')">✕</button>
      </div>
    `;
  }).join('') || '<div class="empty">Aucune opération enregistrée</div>';
}

function editBouOp(kind, id){
  const list = kind === 'retrait' ? bouState.retraits : kind === 'depot' ? bouState.depots : bouState.ventes;
  const v = list.find(v => v.id === id);
  if(!v) return;

  currentEditOpId = id;
  currentBouOpType = kind;
  renderBouOpGrid();
  renderBouOpFields();

  if(kind === 'vente'){
    document.getElementById('bouVenteProduit').value = v.productId;
    document.getElementById('bouVenteQte').value = v.quantite;
    updateBouVenteTotal();
  }else{
    document.getElementById('bouOpMontant').value = v.montant;
  }

  document.getElementById('bouOpNote').value = v.note || '';
  document.getElementById('bouAddOpBtn').textContent = '✓ Enregistrer la modification';
  document.getElementById('bouCancelOpEditBtn').classList.remove('hidden');
}

function cancelEditBouOp(){
  currentEditOpId = null;
  document.getElementById('bouOpNote').value = '';
  document.getElementById('bouAddOpBtn').textContent = '+ Ajouter cette opération';
  document.getElementById('bouCancelOpEditBtn').classList.add('hidden');
  renderBouOpFields();
}

async function removeBouOp(kind, id){
  if(kind === 'retrait') bouState.retraits = bouState.retraits.filter(v => v.id !== id);
  else if(kind === 'depot') bouState.depots = bouState.depots.filter(v => v.id !== id);
  else bouState.ventes = bouState.ventes.filter(v => v.id !== id);

  renderBouOpList();
  await persistBoutique();
}

function backToOpFromBoutiqueSituation(){
  renderBoutiqueService();
  showBouStage('service');
}

// ---------- Clôture ----------

function goToBoutiqueClosing(){
  document.getElementById('bouMontantCompte').value = bouState.montantCompte || '';
  showBouStage('cloture');
}

// ---------- Situation / calculs ----------

function bouShiftTotals(d){
  const totalRetraits = (d.retraits || []).reduce((s,v) => s + v.montant, 0);
  const totalDepots = (d.depots || []).reduce((s,v) => s + v.montant, 0);
  const totalVentes = (d.ventes || []).reduce((s,v) => s + v.montant, 0);
  const fondsCaisse = num(d.fondsCaisse);
  const attendu = fondsCaisse + totalDepots + totalVentes - totalRetraits;
  const montantCompte = num(d.montantCompte);

  return { totalRetraits, totalDepots, totalVentes, fondsCaisse, attendu, montantCompte, ecart: montantCompte - attendu };
}

function computeAndShowBoutiqueSituation(readOnly){
  document.getElementById('bouSituInfoBox').innerHTML = `
    <div class="summary-line"><span>Station</span><span class="v">${escapeHtml(bouState.stationName || '—')}</span></div>
    <div class="summary-line"><span>Hôtesse</span><span class="v">${escapeHtml(bouState.hotesseName || '—')}</span></div>
    <div class="summary-line"><span>Date</span><span class="v">${new Date().toLocaleDateString('fr-FR', { day:'numeric', month:'long', year:'numeric' })}</span></div>
  `;

  const montantCompteInput = document.getElementById('bouMontantCompte');
  if(montantCompteInput && montantCompteInput.value !== '') bouState.montantCompte = montantCompteInput.value;

  const t = bouShiftTotals(bouState);

  document.getElementById('bouSumRetraits').innerHTML = bouState.retraits.map(v => `
    <div class="summary-line"><span>${v.time}${v.note ? ' · ' + escapeHtml(v.note) : ''}</span><span class="v">-${fmt(v.montant)}</span></div>
  `).join('') || '<div class="empty">Aucun retrait</div>';

  document.getElementById('bouSumDepots').innerHTML = bouState.depots.map(v => `
    <div class="summary-line"><span>${v.time}${v.note ? ' · ' + escapeHtml(v.note) : ''}</span><span class="v">+${fmt(v.montant)}</span></div>
  `).join('') || '<div class="empty">Aucun dépôt</div>';

  document.getElementById('bouSumVentes').innerHTML = bouState.ventes.map(v => `
    <div class="summary-line"><span>${escapeHtml(v.productName)} × ${v.quantite}</span><span class="v">+${fmt(v.montant)}</span></div>
  `).join('') || '<div class="empty">Aucune vente</div>';

  document.getElementById('bouSumFinal').innerHTML = `
    <div class="summary-line"><span>Fonds de caisse départ</span><span class="v">${fmt(t.fondsCaisse)} F</span></div>
    <div class="summary-line"><span>+ Dépôts</span><span class="v">${fmt(t.totalDepots)} F</span></div>
    <div class="summary-line"><span>+ Ventes produits</span><span class="v">${fmt(t.totalVentes)} F</span></div>
    <div class="summary-line"><span>− Retraits</span><span class="v">-${fmt(t.totalRetraits)} F</span></div>
    <div class="summary-line total"><span>Montant attendu en caisse</span><span class="v">${fmt(t.attendu)} F</span></div>
    <div class="summary-line total"><span>Montant compté</span><span class="v">${fmt(t.montantCompte)} F</span></div>
  `;

  const ok = t.ecart >= 0;
  document.getElementById('bouSituationBox').innerHTML = `
    <div class="situation-box ${ok ? 'ok' : 'bad'}">
      <div class="tag">${t.ecart === 0 ? 'Caisse juste' : (t.ecart < 0 ? 'Manquant' : 'Excédent')}</div>
      <div class="amount">${t.ecart > 0 ? '+' : ''}${fmt(t.ecart)} F</div>
      <div class="hint">Compté (${fmt(t.montantCompte)}) − Attendu (${fmt(t.attendu)})</div>
    </div>
  `;

  document.getElementById('bouCloseShiftBtn').classList.toggle('hidden', !!readOnly);
  document.getElementById('bouBackToOpBtn').classList.toggle('hidden', !!readOnly);
  document.getElementById('bouBackToClotureBtn').classList.toggle('hidden', !!readOnly);

  if(readOnly){
    document.getElementById('bouSignaturePanel').classList.remove('hidden');
    document.getElementById('bouSignatureInput').style.display = 'none';
    const p = document.querySelector('#bouSignaturePanel p');
    if(p) p.classList.add('hidden');

    let confirmEl = document.getElementById('bouSignatureConfirmed');
    if(!confirmEl){
      confirmEl = document.createElement('div');
      confirmEl.id = 'bouSignatureConfirmed';
      confirmEl.style.cssText = 'font-size:14px;font-weight:700;color:var(--good);';
      document.getElementById('bouSignaturePanel').appendChild(confirmEl);
    }
    confirmEl.textContent = '✓ Signé par ' + escapeHtml(bouState.signature || '—');
  }else{
    document.getElementById('bouSignaturePanel').classList.remove('hidden');
    document.getElementById('bouSignatureInput').style.display = '';
    const p = document.querySelector('#bouSignaturePanel p');
    if(p) p.classList.remove('hidden');

    const confirmEl = document.getElementById('bouSignatureConfirmed');
    if(confirmEl) confirmEl.remove();

    document.getElementById('bouSignatureInput').value = bouState.signature || bouState.hotesseName || '';
  }

  showBouStage('situation');
  window._lastBouSituation = t;
}

function shareBoutiqueWhatsApp(){
  const s = window._lastBouSituation;
  if(!s) return;

  const dateStr = new Date().toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long', year:'numeric' });

  let msg = `*Situation boutique du ${dateStr}*\n`;
  if(bouState.stationName) msg += `Station : ${bouState.stationName}\n`;
  if(bouState.hotesseName) msg += `Hôtesse : ${bouState.hotesseName}\n\n`;
  msg += `Fonds de caisse départ : ${fmt(s.fondsCaisse)} F\n`;
  msg += `Dépôts : +${fmt(s.totalDepots)} F\n`;
  msg += `Ventes produits : +${fmt(s.totalVentes)} F\n`;
  msg += `Retraits : -${fmt(s.totalRetraits)} F\n`;
  msg += `Attendu en caisse : ${fmt(s.attendu)} F\n`;
  msg += `Compté : ${fmt(s.montantCompte)} F\n`;
  msg += `Écart : ${s.ecart > 0 ? '+' : ''}${fmt(s.ecart)} F ${s.ecart < 0 ? '(manquant)' : (s.ecart > 0 ? '(excédent)' : '(caisse juste)')}\n`;
  msg += `\n_Signé par ${bouState.signature || bouState.hotesseName || '—'}_`;

  window.open('https://wa.me/?text=' + encodeURIComponent(msg), '_blank');
}

async function closeBoutiqueShift(){
  const sig = document.getElementById('bouSignatureInput').value.trim();

  if(!sig){
    document.getElementById('bouSignatureMsg').textContent = 'Veuillez taper votre nom pour signer avant de clôturer.';
    document.getElementById('bouSignatureMsg').style.color = 'var(--bad)';
    document.getElementById('bouSignatureInput').focus();
    return;
  }

  bouState.signature = sig;
  bouState.status = 'closed';
  bouState.closedAt = new Date().toISOString();

  const ok = await persistBoutique();
  const msg = document.getElementById('bouStatusMsg');

  if(ok){
    msg.textContent = '✓ Boutique clôturée et archivée';
    updateBouStatusHeader();
    document.getElementById('bouCloseShiftBtn').classList.add('hidden');
    document.getElementById('bouBackToOpBtn').classList.add('hidden');
    document.getElementById('bouBackToClotureBtn').classList.add('hidden');
  }else{
    msg.textContent = "Échec de l'enregistrement — réessayez.";
  }
}

// ---------- Historique ----------

async function loadBoutiqueHistory(){
  try{
    const { data, error } = await sb.from('shifts').select('shift_date,data').eq('user_id', currentUser.id).order('shift_date', { ascending:false }).limit(90);
    if(error) throw error;

    bouHistoryCache = (data || []).filter(r => r.data && r.data.status === 'closed' && Object.prototype.hasOwnProperty.call(r.data, 'fondsCaisse'));
  }catch(e){
    console.warn('Historique indisponible :', e.message);
    bouHistoryCache = [];
  }

  renderBoutiqueHistory();
}

function renderBoutiqueHistory(){
  const now = new Date();
  const ym = now.toISOString().slice(0,7);

  document.getElementById('bouMonthTitle').textContent = 'Récapitulatif — ' + now.toLocaleDateString('fr-FR', { month:'long', year:'numeric' });

  const monthRows = bouHistoryCache.filter(r => r.shift_date.startsWith(ym));

  let monthVentes = 0, monthDepots = 0, monthRetraits = 0, monthEcart = 0;
  monthRows.forEach(r => {
    const t = bouShiftTotals(r.data);
    monthVentes += t.totalVentes;
    monthDepots += t.totalDepots;
    monthRetraits += t.totalRetraits;
    monthEcart += t.ecart;
  });

  document.getElementById('bouMonthRecap').innerHTML = monthRows.length ? `
    <div class="summary-line"><span>Jours travaillés</span><span class="v">${monthRows.length}</span></div>
    <div class="summary-line"><span>Total ventes produits</span><span class="v">${fmt(monthVentes)} F</span></div>
    <div class="summary-line"><span>Total dépôts</span><span class="v">${fmt(monthDepots)} F</span></div>
    <div class="summary-line"><span>Total retraits</span><span class="v">${fmt(monthRetraits)} F</span></div>
    <div class="summary-line total"><span>Écart cumulé</span><span class="v" style="color:${monthEcart < 0 ? 'var(--bad)' : 'var(--good)'}">${monthEcart > 0 ? '+' : ''}${fmt(monthEcart)} F</span></div>
  ` : '<div class="empty">Aucune journée clôturée ce mois-ci</div>';

  document.getElementById('bouHistList').innerHTML = bouHistoryCache.map(r => {
    const t = bouShiftTotals(r.data);
    const d = new Date(r.shift_date + 'T00:00:00');

    return `
      <div class="hist-item" onclick="openBoutiqueHistoryDetail('${r.shift_date}')">
        <div class="hd">
          <div class="date">${d.toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long' })}</div>
          <div class="sub">Ventes ${fmt(t.totalVentes)} F · Compté ${fmt(t.montantCompte)} F</div>
        </div>
        <div class="he ${t.ecart < 0 ? 'bad' : 'good'}">${t.ecart > 0 ? '+' : ''}${fmt(t.ecart)}</div>
      </div>
    `;
  }).join('') || '<div class="empty">Aucune journée archivée pour l\u2019instant</div>';
}

function openBoutiqueHistoryDetail(dateStr){
  const row = bouHistoryCache.find(r => r.shift_date === dateStr);
  if(!row) return;

  const d = row.data;
  const t = bouShiftTotals(d);
  const dObj = new Date(dateStr + 'T00:00:00');
  const ok = t.ecart >= 0;

  document.getElementById('bouDetailInfoBox').innerHTML = `
    <div class="summary-line"><span>Station</span><span class="v">${escapeHtml(d.stationName || '—')}</span></div>
    <div class="summary-line"><span>Hôtesse</span><span class="v">${escapeHtml(d.hotesseName || '—')}</span></div>
    <div class="summary-line"><span>Signé par</span><span class="v" style="color:var(--good)">${escapeHtml(d.signature || '—')}</span></div>
  `;

  document.getElementById('bouDetailBox').innerHTML = `
    <div class="situation-box ${ok ? 'ok' : 'bad'}">
      <div class="tag">${dObj.toLocaleDateString('fr-FR', { weekday:'long', day:'numeric', month:'long', year:'numeric' })}</div>
      <div class="amount">${t.ecart > 0 ? '+' : ''}${fmt(t.ecart)} F</div>
      <div class="hint">Compté (${fmt(t.montantCompte)}) − Attendu (${fmt(t.attendu)})</div>
    </div>
  `;

  document.getElementById('bouDetailRetraits').innerHTML = (d.retraits || []).map(v => `
    <div class="summary-line"><span>${v.time}${v.note ? ' · ' + escapeHtml(v.note) : ''}</span><span class="v">-${fmt(v.montant)}</span></div>
  `).join('') || '<div class="empty">Aucun retrait</div>';

  document.getElementById('bouDetailDepots').innerHTML = (d.depots || []).map(v => `
    <div class="summary-line"><span>${v.time}${v.note ? ' · ' + escapeHtml(v.note) : ''}</span><span class="v">+${fmt(v.montant)}</span></div>
  `).join('') || '<div class="empty">Aucun dépôt</div>';

  document.getElementById('bouDetailVentes').innerHTML = (d.ventes || []).map(v => `
    <div class="summary-line"><span>${escapeHtml(v.productName)} × ${v.quantite}</span><span class="v">+${fmt(v.montant)}</span></div>
  `).join('') || '<div class="empty">Aucune vente</div>';

  document.getElementById('bouDetailFinal').innerHTML = `
    <div class="summary-line"><span>Fonds de caisse départ</span><span class="v">${fmt(t.fondsCaisse)} F</span></div>
    <div class="summary-line total"><span>Attendu en caisse</span><span class="v">${fmt(t.attendu)} F</span></div>
    <div class="summary-line total"><span>Compté</span><span class="v">${fmt(t.montantCompte)} F</span></div>
  `;

  showBouStage('detail');
}
/* =========================================================
   MA STATION — AFFICHAGE DU PLANNING MENSUEL
   Première étape : consultation des plannings enregistrés.
   Ne remplace pas le suivi actuel des pompistes.
========================================================= */

function initShiftPlanningMonth() {
  const input = document.getElementById('shiftPlanningMonth');
  if (!input || input.value) return;

  const now = new Date();
  input.value =
    now.getFullYear() + '-' +
    String(now.getMonth() + 1).padStart(2, '0');
}

async function loadShiftPlanning() {
  const monthInput = document.getElementById('shiftPlanningMonth');
  const list = document.getElementById('shiftPlanningList');
  const message = document.getElementById('shiftPlanningMessage');

  if (!monthInput || !list || !message) return;

  const month = monthInput.value;

  if (!month || !/^\d{4}-\d{2}$/.test(month)) {
    message.textContent = 'Sélectionnez un mois valide.';
    return;
  }

  // La session doit appartenir à un utilisateur connecté.
  const { data: sessionData, error: sessionError } =
    await sb.auth.getSession();

  if (sessionError || !sessionData?.session?.user) {
    message.textContent = 'Connectez-vous pour consulter le planning.';
    return;
  }

  // Le profil doit contenir l'identifiant réel de la station.
  const { data: profile, error: profileError } = await sb
    .from('profiles')
    .select('id, station_id, role, is_active')
    .eq('id', sessionData.session.user.id)
    .maybeSingle();

  if (profileError || !profile || !profile.station_id) {
    message.textContent =
      'Station non identifiée dans votre profil. ' +
      'Aucune donnée n’a été modifiée.';
    return;
  }

  const allowedRoles = [
    'gerant',
    'chef_piste',
    'superviseur',
    'owner'
  ];

  const effectiveRole =
    profile.platform_role === 'owner'
      ? 'owner'
      : String(profile.role || '').toLowerCase();

  if (!allowedRoles.includes(effectiveRole)) {
    message.textContent =
      'Votre rôle ne permet pas de consulter ce planning.';
    return;
  }

  if (profile.is_active === false) {
    message.textContent = 'Ce compte est désactivé.';
    return;
  }

  const monthStart = month + '-01';
  const [year, monthNumber] = month.split('-').map(Number);
  const nextMonthDate = new Date(year, monthNumber, 1);
  const nextMonth =
    nextMonthDate.getFullYear() + '-' +
    String(nextMonthDate.getMonth() + 1).padStart(2, '0') +
    '-01';

  list.innerHTML = '<div class="empty">Chargement du planning…</div>';
  message.textContent = '';

  try {
    const { data, error } = await sb
      .from('shift_plans')
      .select('id, month_start, status, published_at, created_at')
      .eq('station_id', profile.station_id)
      .gte('month_start', monthStart)
      .lt('month_start', nextMonth)
      .order('month_start', { ascending: true });

    if (error) throw error;

    if (!data || data.length === 0) {
      list.innerHTML =
        '<div class="empty">Aucun planning enregistré pour ce mois.</div>';
      message.textContent =
        'Consultation terminée. Aucun planning trouvé.';
      return;
    }

    list.innerHTML = data.map(plan => {
      const statusLabels = {
        draft: 'Brouillon',
        published: 'Publié',
        closed: 'Clôturé'
      };

      const statusLabel =
        statusLabels[plan.status] || 'Statut inconnu';

      return `
        <div class="list-item">
          <span class="ic">🗓️</span>
          <div class="info">
            <div class="t">
              Planning du ${escapeHtml(plan.month_start)}
            </div>
            <div class="s">
              Statut : ${escapeHtml(statusLabel)}
            </div>
          </div>
        </div>
      `;
    }).join('');

    message.textContent =
      data.length + ' planning(s) trouvé(s).';

  } catch (error) {
    console.error('Erreur de chargement du planning :', error);

    list.innerHTML =
      '<div class="empty">Impossible de charger le planning. ' +
      'Vérifiez les droits Supabase et la connexion.</div>';

    message.textContent =
      'Erreur : ' + (error.message || 'chargement impossible');
  }
    }
    
