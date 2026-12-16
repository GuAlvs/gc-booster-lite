/*
 * Content script (mundo isolado). Cuida de:
 *   - configurações (lidas UMA vez + chrome.storage.onChanged; nada de storage.get em loop);
 *   - auto ready / som de partida encontrada;
 *   - barra de progresso de level;
 *   - mostrar IP automaticamente (só CSS).
 *
 * Um único MutationObserver, sem jQuery, sem setInterval permanente.
 */
( () => {
  'use strict';
  if ( window.__gclContentLoaded ) { return; }
  window.__gclContentLoaded = true;

  const DEFAULTS = {
    autoReady: false,
    autoReadyDelay: 0,
    readySound: false,
    soundVolume: 70,
    kdrBadges: true,
    roomAvgKdr: true,
    levelBar: true,
    autoShowIp: false,
  hideComplete: false,
  teamCompare: true
  };

  // Faixas de rating por level (1..21), mesmas usadas pela GC.
  const LEVEL_RATING = [ 1000, 1056, 1116, 1179, 1246, 1316, 1390, 1469, 1552, 1639, 1732, 1830,
    1933, 2042, 2158, 2280, 2408, 2544, 2688, 2840, 2999, 3000 ];

  const LOBBY_PATH = /^\/(?:lobby|ranked|match|hub)/;
  const READY_TEXT = /\bready\b/i;
  const NOT_READY_TEXT = /\b(?:not|un)\s*ready\b|cancel/i;
  const READY_COOLDOWN_MS = 6000;
  const READY_CHECK_GAP_MS = 100;
  const LEVEL_CACHE_TTL_MS = 90 * 1000;

  let settings = { ...DEFAULTS };
  let myPlayerId = null; // lido das tags <script> da GC quando o DOM fica pronto
  let observer = null;

  // ------------------------------------------------------------------ util

  function onDomReady( fn ) {
    if ( document.readyState === 'loading' ) {
      document.addEventListener( 'DOMContentLoaded', fn, { once: true } );
    } else {
      fn();
    }
  }

  function el( tag, className, text ) {
    const node = document.createElement( tag );
    if ( className ) { node.className = className; }
    if ( text !== undefined ) { node.textContent = text; }
    return node;
  }

  function isLobbyPage() {
    return LOBBY_PATH.test( location.pathname );
  }

  // ------------------------------------------------------------------ ponte com o page-hook

  function sendConfigToPage() {
    document.dispatchEvent( new CustomEvent( 'gcl:cfg', {
      detail: JSON.stringify( {
        kdr: settings.kdrBadges,
        roomAvg: settings.roomAvgKdr,
        compare: settings.teamCompare,
        me: myPlayerId
      } )
    } ) );
  }
  document.addEventListener( 'gcl:hello', sendConfigToPage );

  // ------------------------------------------------------------------ som (WebAudio, sem baixar arquivo)

  let audioCtx = null;
  function playReadySound() {
    try {
      audioCtx = audioCtx || new AudioContext();
      if ( audioCtx.state === 'suspended' ) { audioCtx.resume(); }
      const volume = Math.max( 0, Math.min( 100, Number( settings.soundVolume ) ) ) / 100;
      const t0 = audioCtx.currentTime;
      [ 0, 0.18, 0.36 ].forEach( ( offset, i ) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.value = i === 2 ? 1175 : 880;
        gain.gain.setValueAtTime( 0.0001, t0 + offset );
        gain.gain.exponentialRampToValueAtTime( Math.max( 0.0002, volume * 0.6 ), t0 + offset + 0.02 );
        gain.gain.exponentialRampToValueAtTime( 0.0001, t0 + offset + 0.15 );
        osc.connect( gain ).connect( audioCtx.destination );
        osc.start( t0 + offset );
        osc.stop( t0 + offset + 0.16 );
      } );
    } catch ( _e ) { /* áudio indisponível */ }
  }

  // ------------------------------------------------------------------ auto ready

  let lastReadyCheck = 0;
  let readyTrailTimer = 0;
  let lastReadyHandledAt = 0;
  let pendingAccept = null; // { timer, toast }

  function findReadyButton() {
    // HTMLCollection "viva": não aloca lista nova a cada chamada.
    const buttons = document.getElementsByTagName( 'button' );
    for ( let i = 0; i < buttons.length; i++ ) {
      const b = buttons[i];
      if ( b.disabled ) { continue; }
      const text = b.textContent;
      if ( !text || text.length > 40 || !READY_TEXT.test( text ) || NOT_READY_TEXT.test( text ) ) { continue; }
      if ( b.closest( '.gcl-ui' ) ) { continue; }
      return b;
    }
    return null;
  }

  function cancelPendingAccept() {
    if ( !pendingAccept ) { return; }
    clearTimeout( pendingAccept.timer );
    pendingAccept.toast.remove();
    pendingAccept = null;
  }

  function clickReady() {
    const button = findReadyButton();
    if ( button ) { button.click(); }
  }

  function showAcceptToast( seconds ) {
    const toast = el( 'div', 'gcl-ui gcl-toast' );
    const label = el( 'span', '', `Aceitando partida em ${seconds}s` );
    const cancel = el( 'button', 'gcl-toast-btn', 'Cancelar' );
    const now = el( 'button', 'gcl-toast-btn gcl-toast-btn--primary', 'Aceitar agora' );
    cancel.type = 'button';
    now.type = 'button';
    cancel.addEventListener( 'click', cancelPendingAccept );
    now.addEventListener( 'click', () => { cancelPendingAccept(); clickReady(); } );
    toast.append( label, cancel, now );
    document.body.appendChild( toast );
    return toast;
  }

  function onReadyAppeared() {
    if ( settings.readySound ) { playReadySound(); }
    if ( !settings.autoReady ) { return; }

    const delay = Math.max( 0, Math.min( 10, Number( settings.autoReadyDelay ) || 0 ) );
    if ( delay === 0 ) {
      clickReady();
      return;
    }
    cancelPendingAccept();
    const toast = showAcceptToast( delay );
    pendingAccept = {
      toast,
      timer: setTimeout( () => {
        cancelPendingAccept();
        clickReady();
      }, delay * 1000 )
    };
  }

  function checkReady() {
    if ( !( settings.autoReady || settings.readySound ) || !isLobbyPage() ) { return; }

    // Throttle com borda de subida: a primeira mutação verifica na hora (importante com a
    // aba em segundo plano, onde timers são atrasados), as seguintes no máximo a cada 100ms.
    const now = performance.now();
    if ( now - lastReadyCheck < READY_CHECK_GAP_MS ) {
      if ( !readyTrailTimer ) {
        readyTrailTimer = setTimeout( () => { readyTrailTimer = 0; checkReady(); }, READY_CHECK_GAP_MS );
      }
      return;
    }
    lastReadyCheck = now;

    if ( Date.now() - lastReadyHandledAt < READY_COOLDOWN_MS ) { return; }
    if ( !findReadyButton() ) { return; }
    lastReadyHandledAt = Date.now();
    onReadyAppeared();
  }

  // ------------------------------------------------------------------ barra de level

  function getPlayerId() {
    const scripts = document.scripts;
    const patterns = [
      /window\.currentUser\s*=\s*\{[\s\S]*?["']?\bid["']?\s*:\s*["']?(\d+)/,
      /["']?plID["']?\s*:\s*["']?(\d+)/
    ];
    for ( let i = 0; i < scripts.length; i++ ) {
      const s = scripts[i];
      if ( s.src ) { continue; }
      const text = s.textContent;
      if ( !text || ( !text.includes( 'currentUser' ) && !text.includes( 'plID' ) ) ) { continue; }
      for ( const re of patterns ) {
        const m = re.exec( text );
        if ( m ) { return m[1]; }
      }
    }
    return null;
  }

  async function fetchJson( url ) {
    const res = await fetch( url, {
      credentials: 'include',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout( 8000 )
    } );
    if ( !res.ok ) { throw new Error( `HTTP ${res.status}` ); }
    return res.json();
  }

  async function loadLevelData( playerId ) {
    const cacheKey = `gcl-level-${playerId}`;
    try {
      const cached = JSON.parse( sessionStorage.getItem( cacheKey ) || 'null' );
      if ( cached && Date.now() - cached.at < LEVEL_CACHE_TTL_MS ) { return cached.data; }
    } catch ( _e ) { /* cache inválido */ }

    const base = `${location.origin}`;
    const [ init, card ] = await Promise.allSettled( [
      fetchJson( `${base}/api/box/init/${encodeURIComponent( playerId )}` ),
      fetchJson( `${base}/api/player-card/${encodeURIComponent( playerId )}` )
    ] );
    const info = init.status === 'fulfilled' ? init.value?.playerInfo : null;
    const matches = init.status === 'fulfilled' ? init.value?.lastMatches : null;
    const cardData = card.status === 'fulfilled' ? card.value : null;

    const kdrStat = Array.isArray( cardData?.stats ) ? cardData.stats.find( s => s?.stat === 'KDR' ) : null;
    const rawKdr = kdrStat?.value ?? cardData?.kdr;
    const kdr = rawKdr === null || rawKdr === undefined || rawKdr === '' ?
      NaN : Number( String( rawKdr ).replace( ',', '.' ) );
    const last = Array.isArray( matches ) && matches.length ? matches[matches.length - 1] : null;

    const data = {
      nick: info?.nick ?? null,
      level: Number( info?.level ),
      rating: Number( info?.rating ),
      kdr: Number.isFinite( kdr ) ? kdr : null,
      lastDiff: last && Number.isFinite( Number( last.ratingDiff ) ) ? Number( last.ratingDiff ) : null,
      lastId: last?.id ?? null
    };
    if ( init.status === 'fulfilled' || card.status === 'fulfilled' ) {
      try { sessionStorage.setItem( cacheKey, JSON.stringify( { at: Date.now(), data } ) ); } catch ( _e ) { /* cheio */ }
    }
    return data;
  }

  function levelProgress( level, rating ) {
    if ( !Number.isInteger( level ) || level < 1 || level >= LEVEL_RATING.length || !Number.isFinite( rating ) ) {
      return null;
    }
    const min = LEVEL_RATING[level - 1];
    const max = LEVEL_RATING[level];
    return {
      min,
      max,
      next: level < LEVEL_RATING.length - 1 ? level + 1 : null,
      pct: Math.max( 0, Math.min( 100, ( ( rating - min ) / ( max - min ) ) * 100 ) ),
      toRise: max - rating,
      toDrop: rating - min
    };
  }

  let levelBarEl = null;

  // Cor principal da badge de cada level da GC (0 a 21).
  const LEVEL_COLORS = [ '#58597a', '#643284', '#5c2d84', '#532883', '#492381', '#402686', '#2d3a8a', '#2967b0',
    '#2967b0', '#2a7bc2', '#2a8acc', '#3e9cb7', '#53a18b', '#68a761', '#7cac35', '#91b20a', '#bdb700', '#f0bc00',
    '#f89a06', '#f46e12', '#ff0022', '#ff0022' ];

  const CHEVRON_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
    '<path d="M4 10l4-4 4 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
    'stroke-linejoin="round"/></svg>';

  function removeLevelBar() {
    if ( levelBarEl ) { levelBarEl.remove(); levelBarEl = null; }
  }

  function statTile( label, value, tone, href ) {
    const tile = el( href ? 'a' : 'div', `gcl-stat${tone ? ` gcl-stat--${tone}` : ''}` );
    if ( href ) {
      tile.href = href;
      tile.title = 'Abrir última partida';
    }
    tile.append( el( 'span', 'gcl-stat-label', label ), el( 'span', 'gcl-stat-value', value ) );
    return tile;
  }

  function setCollapsed( bar, toggle, collapsed ) {
    bar.classList.toggle( 'gcl-collapsed', collapsed );
    toggle.setAttribute( 'aria-expanded', String( !collapsed ) );
    toggle.setAttribute( 'aria-label', collapsed ? 'Expandir progresso' : 'Recolher progresso' );
    toggle.title = collapsed ? 'Expandir' : 'Recolher';
  }

  async function renderLevelBar() {
    if ( !settings.levelBar || levelBarEl || !document.body ) { return; }
    const playerId = getPlayerId();
    if ( !playerId ) { return; }

    const bar = el( 'section', 'gcl-ui gcl-level gcl-loading' );
    bar.setAttribute( 'aria-label', 'Progresso de level' );
    levelBarEl = bar;

    // Cabeçalho: badge do level, nome/rating e o botão de recolher, lado a lado.
    // O botão fica no fluxo do cabeçalho, nunca por cima das informações.
    const header = el( 'div', 'gcl-level-header' );
    const badge = el( 'div', 'gcl-level-badge', '–' );
    const identity = el( 'div', 'gcl-level-id' );
    const nick = el( 'span', 'gcl-level-nick', 'Carregando…' );
    const sub = el( 'span', 'gcl-level-sub', '' );
    identity.append( nick, sub );
    const toggle = el( 'button', 'gcl-level-toggle' );
    toggle.type = 'button';
    toggle.innerHTML = CHEVRON_SVG;
    header.append( badge, identity, toggle );
    const body = el( 'div', 'gcl-level-body' );
    bar.append( header, body );
    setCollapsed( bar, toggle, false );
    document.body.appendChild( bar );

    toggle.addEventListener( 'click', () => {
      const collapsed = !bar.classList.contains( 'gcl-collapsed' );
      setCollapsed( bar, toggle, collapsed );
      chrome.storage.local.set( { levelBarCollapsed: collapsed } );
    } );
    chrome.storage.local.get( { levelBarCollapsed: false }, r => {
      if ( r.levelBarCollapsed ) { setCollapsed( bar, toggle, true ); }
    } );

    let data;
    try {
      data = await loadLevelData( playerId );
    } catch ( _e ) {
      data = null;
    }
    if ( levelBarEl !== bar ) { return; } // desativado enquanto carregava
    bar.classList.remove( 'gcl-loading' );

    const prog = data ? levelProgress( data.level, data.rating ) : null;
    if ( !prog ) {
      nick.textContent = 'Progresso indisponível';
      sub.textContent = 'Faça login na GC';
      bar.classList.add( 'gcl-empty' );
      return;
    }

    const pct = prog.pct;
    const color = LEVEL_COLORS[Math.min( 21, Math.max( 0, data.level ) )];
    bar.style.setProperty( '--gcl-accent', color );
    bar.style.setProperty( '--gcl-pct', `${pct.toFixed( 1 )}%` );

    badge.textContent = String( data.level );
    nick.textContent = data.nick || 'Você';
    sub.textContent = '';
    sub.append( el( 'span', 'gcl-level-rating', `${data.rating}` ), el( 'span', 'gcl-level-dot', '·' ),
      el( 'span', 'gcl-level-pct', `${Math.round( pct )}%` ) );

    const progress = el( 'div', 'gcl-level-progress' );
    const labels = el( 'div', 'gcl-level-labels' );
    labels.append(
      el( 'span', '', `Lv ${data.level}` ),
      el( 'span', 'gcl-level-range', `${prog.min} – ${prog.next ? prog.max : '∞'}` ),
      el( 'span', '', prog.next ? `Lv ${prog.next}` : 'Máx' )
    );
    const track = el( 'div', 'gcl-level-track' );
    track.setAttribute( 'role', 'progressbar' );
    track.setAttribute( 'aria-valuemin', '0' );
    track.setAttribute( 'aria-valuemax', '100' );
    track.setAttribute( 'aria-valuenow', pct.toFixed( 0 ) );
    track.append( el( 'div', 'gcl-level-fill' ) );
    progress.append( track, labels );

    const stats = el( 'div', 'gcl-level-stats' );
    stats.append(
      statTile( 'Subir', prog.next ? `+${prog.toRise}` : '—', 'up' ),
      statTile( 'Cair', `−${prog.toDrop + 1}`, 'down' )
    );
    if ( data.kdr !== null ) { stats.append( statTile( 'KDR', data.kdr.toFixed( 2 ) ) ); }
    if ( data.lastDiff !== null ) {
      stats.append( statTile( 'Última', `${data.lastDiff > 0 ? '+' : data.lastDiff < 0 ? '−' : ''}${Math.abs( data.lastDiff )}`,
        data.lastDiff < 0 ? 'down' : 'up',
        data.lastId ? `${location.origin}/lobby/partida/${encodeURIComponent( data.lastId )}` : null ) );
    }
    body.append( progress, stats );
  }

  // ------------------------------------------------------------------ aplicar config

  function applyBodyClasses() {
    if ( !document.body ) { return; }
    document.body.classList.toggle( 'gcl-show-ip', Boolean( settings.autoShowIp ) );
    document.body.classList.toggle( 'gcl-hide-complete', Boolean( settings.hideComplete ) );
  }

  // Som de "complete recebido" da GC: um <audio id="soundCompletePlayerReceived">.
  // Evento 'play' não borbulha, mas passa pela fase de captura do document: um único
  // listener corta o som sem precisar vigiar o DOM.
  const COMPLETE_SOUND_ID = 'soundCompletePlayerReceived';
  document.addEventListener( 'play', event => {
    const media = event.target;
    if ( !settings.hideComplete || !media || media.id !== COMPLETE_SOUND_ID ) { return; }
    media.muted = true;
    media.pause();
    try { media.currentTime = 0; } catch ( _e ) { /* ignore */ }
  }, true );

  function ensureObserver() {
    const needed = settings.autoReady || settings.readySound;
    if ( needed && !observer && document.body ) {
      observer = new MutationObserver( checkReady );
      observer.observe( document.body, { childList: true, subtree: true } );
      checkReady();
    } else if ( !needed && observer ) {
      observer.disconnect();
      observer = null;
      cancelPendingAccept();
    }
  }

  function applyAll() {
    if ( !myPlayerId ) {
      myPlayerId = getPlayerId();
      if ( myPlayerId ) { sendConfigToPage(); }
    }
    applyBodyClasses();
    ensureObserver();
    if ( settings.levelBar ) { renderLevelBar(); } else { removeLevelBar(); }
  }

  chrome.storage.sync.get( DEFAULTS, stored => {
    settings = { ...DEFAULTS, ...stored };
    sendConfigToPage();
    onDomReady( applyAll );
  } );

  chrome.storage.onChanged.addListener( ( changes, area ) => {
    if ( area !== 'sync' ) { return; }
    let touched = false;
    for ( const key in changes ) {
      if ( key in DEFAULTS ) {
        settings[key] = changes[key].newValue ?? DEFAULTS[key];
        touched = true;
      }
    }
    if ( !touched ) { return; }
    if ( 'kdrBadges' in changes || 'roomAvgKdr' in changes || 'teamCompare' in changes ) { sendConfigToPage(); }
    onDomReady( applyAll );
  } );
} )();
