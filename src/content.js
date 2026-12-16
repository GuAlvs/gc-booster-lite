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
  teamCompare: true,
  mapStats: true
  };

  // Faixas de rating por level (1..21), mesmas usadas pela GC.
  const LEVEL_RATING = [ 1000, 1056, 1116, 1179, 1246, 1316, 1390, 1469, 1552, 1639, 1732, 1830,
    1933, 2042, 2158, 2280, 2408, 2544, 2688, 2840, 2999, 3000 ];

  const LOBBY_PATH = /^\/(?:lobby|ranked|match|hub)/;
  const READY_TEXT = /\bready\b/i;
  const NOT_READY_TEXT = /\b(?:not|un)\s*ready\b|cancel/i;
  const READY_COOLDOWN_MS = 6000;
  const READY_CHECK_GAP_MS = 100;
  const LEVEL_REFRESH_MS = 60 * 1000; // atualização automática com a aba visível
  const LEVEL_MIN_GAP_MS = 20 * 1000; // intervalo mínimo entre duas buscas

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
      cache: 'no-store',
      signal: AbortSignal.timeout( 8000 )
    } );
    if ( !res.ok ) { throw new Error( `HTTP ${res.status}` ); }
    return res.json();
  }

  async function loadLevelData( playerId ) {
    // Sem cache: cada busca pede dado novo (parâmetro único evita qualquer cache no caminho).
    const base = `${location.origin}`;
    const bust = `_=${Date.now()}`;
    const [ init, card ] = await Promise.allSettled( [
      fetchJson( `${base}/api/box/init/${encodeURIComponent( playerId )}?${bust}` ),
      fetchJson( `${base}/api/player-card/${encodeURIComponent( playerId )}?${bust}` )
    ] );
    if ( init.status === 'rejected' && card.status === 'rejected' ) { throw init.reason; }
    const info = init.status === 'fulfilled' ? init.value?.playerInfo : null;
    const matches = init.status === 'fulfilled' ? init.value?.lastMatches : null;
    const cardData = card.status === 'fulfilled' ? card.value : null;

    const kdrStat = Array.isArray( cardData?.stats ) ? cardData.stats.find( s => s?.stat === 'KDR' ) : null;
    const rawKdr = kdrStat?.value ?? cardData?.kdr;
    const kdr = rawKdr === null || rawKdr === undefined || rawKdr === '' ?
      NaN : Number( String( rawKdr ).replace( ',', '.' ) );
    const last = pickLastMatch( matches );

    const data = {
      nick: info?.nick ?? null,
      level: Number( info?.level ),
      rating: Number( info?.rating ),
      kdr: Number.isFinite( kdr ) ? kdr : null,
      lastDiff: last && Number.isFinite( Number( last.ratingDiff ) ) ? Number( last.ratingDiff ) : null,
      lastId: last?.id ?? null
    };
    return data;
  }

  // A ordem de lastMatches não é garantida: a mais recente é a de maior id.
  function pickLastMatch( matches ) {
    if ( !Array.isArray( matches ) || !matches.length ) { return null; }
    const numeric = matches.every( m => Number.isFinite( Number( m?.id ) ) );
    if ( !numeric ) { return matches[matches.length - 1]; }
    return matches.reduce( ( a, b ) => ( Number( b.id ) > Number( a.id ) ? b : a ) );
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
    levelUi = null;
    clearTimeout( levelTimer );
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

  let levelUi = null; // { bar, badge, nick, sub, body, playerId }
  let levelLoading = false;
  let levelLastFetch = 0;
  let levelTimer = 0;

  function renderLevelBar() {
    if ( !settings.levelBar || levelBarEl || !document.body ) { return; }
    const playerId = myPlayerId || getPlayerId();
    if ( !playerId ) { return; }

    const bar = el( 'section', 'gcl-ui gcl-level gcl-loading' );
    bar.setAttribute( 'aria-label', 'Progresso de level' );
    levelBarEl = bar;

    // Cabeçalho: badge do level, nome/rating e o botão de recolher, lado a lado.
    // O botão fica no fluxo do cabeçalho, nunca por cima das informações.
    const header = el( 'div', 'gcl-level-header' );
    const badge = el( 'button', 'gcl-level-badge', '–' );
    badge.type = 'button';
    badge.title = 'Atualizar agora';
    badge.setAttribute( 'aria-label', 'Atualizar progresso' );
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
    badge.addEventListener( 'click', () => refreshLevelBar( true ) );

    levelUi = { bar, badge, nick, sub, body, playerId };
    refreshLevelBar( true );
    scheduleLevelRefresh();
  }

  // Voltou para a aba (ex.: depois de jogar): atualiza, respeitando o intervalo mínimo.
  document.addEventListener( 'visibilitychange', () => {
    if ( !document.hidden ) { refreshLevelBar( false ); }
  } );

  function scheduleLevelRefresh() {
    clearTimeout( levelTimer );
    levelTimer = setTimeout( () => {
      if ( !document.hidden ) { refreshLevelBar( false ); }
      if ( levelUi ) { scheduleLevelRefresh(); }
    }, LEVEL_REFRESH_MS );
  }

  async function refreshLevelBar( force ) {
    const ui = levelUi;
    if ( !ui || levelLoading ) { return; }
    if ( !force && Date.now() - levelLastFetch < LEVEL_MIN_GAP_MS ) { return; }
    levelLoading = true;
    levelLastFetch = Date.now();
    ui.bar.classList.add( 'gcl-refreshing' );
    let data = null;
    try {
      data = await loadLevelData( ui.playerId );
    } catch ( _e ) {
      data = null;
    } finally {
      levelLoading = false;
    }
    if ( levelUi !== ui ) { return; } // desativado enquanto carregava
    ui.bar.classList.remove( 'gcl-refreshing', 'gcl-loading' );
    // Falha numa atualização não apaga o que já estava na tela.
    const usable = data && levelProgress( data.level, data.rating );
    if ( !usable && ui.bar.dataset.filled ) { return; }
    fillLevelBar( ui, data );
  }

  function fillLevelBar( ui, data ) {
    const { bar, badge, nick, sub, body } = ui;
    const prog = data ? levelProgress( data.level, data.rating ) : null;
    if ( !prog ) {
      nick.textContent = 'Progresso indisponível';
      sub.textContent = 'Faça login na GC';
      bar.classList.add( 'gcl-empty' );
      return;
    }
    bar.classList.remove( 'gcl-empty' );
    bar.dataset.filled = '1';

    const pct = prog.pct;
    const color = LEVEL_COLORS[Math.min( 21, Math.max( 0, data.level ) )];
    bar.style.setProperty( '--gcl-accent', color );
    bar.style.setProperty( '--gcl-pct', `${pct.toFixed( 1 )}%` );

    badge.textContent = String( data.level );
    nick.textContent = data.nick || 'Você';
    sub.textContent = '';
    sub.append( el( 'span', 'gcl-level-rating', `${data.rating}` ), el( 'span', 'gcl-level-dot', '·' ),
      el( 'span', 'gcl-level-pct', `${Math.round( pct )}%` ) );
    bar.title = `Atualizado às ${new Date().toLocaleTimeString( 'pt-BR', { hour: '2-digit', minute: '2-digit' } )}`;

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
    body.replaceChildren( progress, stats );
  }

  // ------------------------------------------------------------------ win % por mapa (tela de vetos)
  //
  // Quando os cards de mapa aparecem: 1 requisição para saber os times (/api/lobby/match) e
  // o histórico por mapa de cada jogador (/api/box/history/{id}/maps), no máximo 3 por vez
  // e com cache de 12 h por jogador. A % do time = vitórias ÷ partidas somando os jogadores,
  // então quem jogou mais o mapa pesa mais. Mapas com pouca amostra ficam esmaecidos e não
  // concorrem ao destaque.

  const MAP_CARD_CLASS = 'WasdMapCard';
  const MAP_MIN_TEAM_MATCHES = 8;
  const MAP_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
  const MAP_CHECK_GAP_MS = 400;
  const MAP_FETCH_CONCURRENCY = 3;

  const mapCards = document.getElementsByClassName( MAP_CARD_CLASS ); // coleção viva
  let mapState = null; // { status, key, teams, mineSide, best }
  let mapLoadSeq = 0;
  let mapCardsWerePresent = false;
  let lastMapCheck = 0;
  let mapTrailTimer = 0;

  function normMap( name ) {
    return String( name || '' ).trim().toLowerCase().replace( /^de_/, '' ).replace( /\s+/g, '_' );
  }

  function mapTitleOf( card ) {
    const t = card.querySelector( '.WasdMapCard__mapTitle' );
    return t ? t.textContent : '';
  }

  async function mapLimit( items, limit, fn ) {
    const out = new Array( items.length );
    let next = 0;
    const worker = async () => {
      while ( next < items.length ) {
        const i = next++;
        out[i] = await fn( items[i] );
      }
    };
    await Promise.all( Array.from( { length: Math.min( limit, items.length ) }, worker ) );
    return out;
  }

  // Retorna { mapa: [vitórias, partidas] } ou null se a GC recusar.
  async function loadPlayerMaps( id ) {
    const key = `gcl-maps-${id}`;
    try {
      const cached = JSON.parse( localStorage.getItem( key ) || 'null' );
      if ( cached && Date.now() - cached.at < MAP_CACHE_TTL_MS ) { return cached.maps; }
    } catch ( _e ) { /* cache inválido */ }
    let list;
    try {
      list = await fetchJson( `${location.origin}/api/box/history/${encodeURIComponent( id )}/maps` );
    } catch ( _e ) {
      return null;
    }
    const maps = {};
    if ( Array.isArray( list ) ) {
      for ( const m of list ) {
        const name = normMap( m?.map );
        if ( !name ) { continue; }
        const entry = maps[name] || ( maps[name] = [ 0, 0 ] );
        entry[1]++;
        if ( m.win ) { entry[0]++; }
      }
    }
    try { localStorage.setItem( key, JSON.stringify( { at: Date.now(), maps } ) ); } catch ( _e ) { /* cheio */ }
    return maps;
  }

  function teamPlayers( team ) {
    const players = Array.isArray( team?.players ) ? team.players : [];
    return players
      .map( p => ( { id: String( p?.id ?? p?.idplayer ?? '' ), nick: p?.nick || p?.player?.nick || '' } ) )
      .filter( p => p.id );
  }

  function aggregateTeam( players, histories ) {
    const maps = {};
    players.forEach( ( p, i ) => {
      const h = histories[i];
      if ( !h ) { return; }
      for ( const name in h ) {
        const [ w, t ] = h[name];
        const agg = maps[name] || ( maps[name] = { wins: 0, total: 0, players: [] } );
        agg.wins += w;
        agg.total += t;
        agg.players.push( { nick: p.nick || `#${p.id}`, wins: w, total: t } );
      }
    } );
    return maps;
  }

  function showMapNotice( text ) {
    const toast = el( 'div', 'gcl-ui gcl-toast', text );
    document.body.appendChild( toast );
    setTimeout( () => toast.remove(), 6000 );
  }

  async function loadMapStats() {
    const seq = ++mapLoadSeq;
    const previous = mapState;
    mapState = { status: 'loading' };
    let match;
    try {
      match = await fetchJson( `${location.origin}/api/lobby/match` );
    } catch ( _e ) {
      match = null;
    }
    if ( seq !== mapLoadSeq ) { return; }
    const a = teamPlayers( match?.data?.teamA );
    const b = teamPlayers( match?.data?.teamB );
    if ( !a.length || !b.length ) {
      mapState = { status: 'error' };
      return;
    }
    const key = [ ...a, ...b ].map( p => p.id ).join( ',' );
    if ( previous?.status === 'ready' && previous.key === key ) {
      mapState = previous;
      renderMapStats();
      return;
    }

    const all = [ ...a, ...b ];
    const histories = await mapLimit( all, MAP_FETCH_CONCURRENCY, p => loadPlayerMaps( p.id ) );
    if ( seq !== mapLoadSeq ) { return; }
    if ( histories.every( h => h === null ) ) {
      mapState = { status: 'error', key };
      showMapNotice( 'Win % por mapa indisponível: a GC não liberou o histórico dos jogadores.' );
      return;
    }

    const me = myPlayerId ? String( myPlayerId ) : null;
    const mineSide = me && a.some( p => p.id === me ) ? 'A' : me && b.some( p => p.id === me ) ? 'B' : null;
    mapState = {
      status: 'ready',
      key,
      mineSide,
      teams: {
        A: { maps: aggregateTeam( a, histories.slice( 0, a.length ) ), missing: histories.slice( 0, a.length ).filter( h => !h ).length },
        B: { maps: aggregateTeam( b, histories.slice( a.length ) ), missing: histories.slice( a.length ).filter( h => !h ).length }
      }
    };
    renderMapStats();
  }

  function teamRate( side, map ) {
    const agg = mapState.teams[side].maps[map];
    if ( !agg || !agg.total ) { return { pct: null, total: 0, agg: null }; }
    return { pct: ( agg.wins / agg.total ) * 100, total: agg.total, agg };
  }

  function bestMapFor( side, visible ) {
    let best = null;
    for ( const map of visible ) {
      const r = teamRate( side, map );
      if ( r.pct === null || r.total < MAP_MIN_TEAM_MATCHES ) { continue; }
      if ( !best || r.pct > best.pct || ( r.pct === best.pct && r.total > best.total ) ) {
        best = { map, pct: r.pct, total: r.total };
      }
    }
    return best;
  }

  function sideLabel( side ) {
    if ( !mapState.mineSide ) { return side === 'A' ? 'Time A' : 'Time B'; }
    return side === mapState.mineSide ? 'Seu time' : 'Adversário';
  }

  function tooltipFor( side, map, r ) {
    const lines = [ `${sideLabel( side )} — ${r.agg ? `${r.agg.wins}V / ${r.agg.total}P` : 'sem partidas'}` ];
    if ( r.agg ) {
      for ( const p of [ ...r.agg.players ].sort( ( x, y ) => y.total - x.total ) ) {
        lines.push( `  ${p.nick}: ${p.wins}/${p.total} (${Math.round( ( p.wins / p.total ) * 100 )}%)` );
      }
    }
    if ( r.total && r.total < MAP_MIN_TEAM_MATCHES ) { lines.push( '  (amostra pequena)' ); }
    return lines.join( '\n' );
  }

  // Mapa já vetado / pré-vetado. A GC deixa "VETAR"/"VETADO" escondidos em TODOS os cards
  // (aparecem no hover) e usa classes com "veto" em todos eles, então só vale o que está
  // visível: o nome riscado ou um rótulo "VETADO"/"PRÉ-VETADO" visível.
  const VETO_LABEL = /^\s*(?:pr[ée]\s*-?\s*)?vetad[oa]\s*$/i;

  function isVisible( node ) {
    if ( typeof node.checkVisibility === 'function' ) {
      return node.checkVisibility( { checkOpacity: true, checkVisibilityCSS: true } );
    }
    return node.offsetParent !== null;
  }

  function isVetoed( card ) {
    const title = card.querySelector( '.WasdMapCard__mapTitle' );
    for ( let n = title; n && n !== card.parentElement; n = n.parentElement ) {
      if ( getComputedStyle( n ).textDecorationLine.includes( 'line-through' ) ) { return true; }
    }
    const nodes = card.querySelectorAll( 'span, div, p, strong' );
    for ( let i = 0; i < nodes.length; i++ ) {
      const node = nodes[i];
      if ( node.childElementCount > 1 || node.closest( '.gcl-map' ) ) { continue; }
      if ( VETO_LABEL.test( node.textContent ) && isVisible( node ) ) { return true; }
    }
    return false;
  }

  function clearMapStats() {
    document.querySelectorAll( '.gcl-map, .gcl-map-legend' ).forEach( n => n.remove() );
    document.querySelectorAll( '.gcl-map-card' ).forEach( c =>
      c.classList.remove( 'gcl-map-card', 'gcl-map-best-mine', 'gcl-map-best-opp' ) );
  }

  function renderMapLegend( cards ) {
    let common = cards[0].parentElement;
    while ( common && !cards.every( c => common.contains( c ) ) ) { common = common.parentElement; }
    if ( !common || common === document.body ) { return; }
    const prev = common.previousElementSibling;
    if ( prev && prev.classList.contains( 'gcl-map-legend' ) ) { return; }
    document.querySelectorAll( '.gcl-map-legend' ).forEach( n => n.remove() );
    const legend = el( 'div', 'gcl-ui gcl-map-legend' );
    const mineLabel = mapState.mineSide ? 'Seu time' : 'Time A';
    const oppLabel = mapState.mineSide ? 'Adversário' : 'Time B';
    legend.append(
      el( 'span', 'gcl-map-legend-item gcl-map-legend-item--mine', mineLabel ),
      el( 'span', 'gcl-map-legend-item gcl-map-legend-item--opp', oppLabel ),
      el( 'span', 'gcl-map-legend-hint', 'win % por mapa · passe o mouse para detalhes' )
    );
    common.before( legend );
  }

  function renderMapStats() {
    if ( !mapState || mapState.status !== 'ready' || !mapCards.length ) { return; }
    const cards = [ ...mapCards ];
    const names = cards.map( c => normMap( mapTitleOf( c ) ) );
    const vetoed = cards.map( isVetoed );
    const available = names.filter( ( n, i ) => n && !vetoed[i] );
    const mineSide = mapState.mineSide === 'B' ? 'B' : 'A';
    const oppSide = mineSide === 'A' ? 'B' : 'A';
    const bestMine = bestMapFor( mineSide, available );
    const bestOpp = bestMapFor( oppSide, available );

    renderMapLegend( cards );

    cards.forEach( ( card, i ) => {
      const map = names[i];
      if ( !map ) { return; }
      let box = null;
      for ( let c = card.lastElementChild; c; c = c.previousElementSibling ) {
        if ( c.classList.contains( 'gcl-map' ) ) { box = c; break; }
      }
      if ( vetoed[i] ) {
        // Vetado: sem estatística e sem destaque, para não poluir.
        if ( box ) { box.remove(); }
        card.classList.remove( 'gcl-map-best-mine', 'gcl-map-best-opp' );
        return;
      }

      const a = teamRate( mineSide, map );
      const b = teamRate( oppSide, map );
      const isBestMine = bestMine?.map === map;
      const isBestOpp = bestOpp?.map === map;
      const sig = [ a.pct, a.total, b.pct, b.total, isBestMine, isBestOpp ].join( '|' );
      if ( box && box.dataset.sig === sig ) { return; } // nada mudou: não toca no DOM

      if ( !card.classList.contains( 'gcl-map-card' ) ) { card.classList.add( 'gcl-map-card' ); }
      card.classList.toggle( 'gcl-map-best-mine', isBestMine );
      card.classList.toggle( 'gcl-map-best-opp', isBestOpp );

      const next = el( 'div', 'gcl-ui gcl-map' );
      next.dataset.sig = sig;
      next.title = `${tooltipFor( mineSide, map, a )}\n\n${tooltipFor( oppSide, map, b )}`;

      const fmt = r => ( r.pct === null ? '—' : `${r.total < MAP_MIN_TEAM_MATCHES ? '~' : ''}${Math.round( r.pct )}%` );
      const strip = el( 'div', 'gcl-map-strip' );
      const left = el( 'span', 'gcl-map-num gcl-map-num--mine', fmt( a ) );
      const right = el( 'span', 'gcl-map-num gcl-map-num--opp', fmt( b ) );
      if ( a.pct !== null && a.total < MAP_MIN_TEAM_MATCHES ) { left.classList.add( 'gcl-map-num--low' ); }
      if ( b.pct !== null && b.total < MAP_MIN_TEAM_MATCHES ) { right.classList.add( 'gcl-map-num--low' ); }
      const bar = el( 'span', 'gcl-map-bar' );
      const share = a.pct !== null && b.pct !== null && a.pct + b.pct > 0 ? ( a.pct / ( a.pct + b.pct ) ) * 100 : 50;
      bar.style.setProperty( '--gcl-share', `${share.toFixed( 1 )}%` );
      if ( a.pct === null || b.pct === null ) { bar.classList.add( 'gcl-map-bar--empty' ); }
      strip.append( left, bar, right );
      next.append( strip );

      if ( isBestMine || isBestOpp ) {
        let text;
        let tone;
        if ( isBestMine && isBestOpp ) {
          text = '★ Melhor dos dois';
          tone = 'both';
        } else if ( isBestMine ) {
          text = mapState.mineSide ? '★ Seu melhor' : '★ Melhor do A';
          tone = 'mine';
        } else {
          text = mapState.mineSide ? '★ Melhor deles' : '★ Melhor do B';
          tone = 'opp';
        }
        next.append( el( 'span', `gcl-map-tag gcl-map-tag--${tone}`, text ) );
      }
      if ( box ) { box.replaceWith( next ); } else { card.appendChild( next ); }
    } );
  }

  function checkMaps() {
    if ( !settings.mapStats || !isLobbyPage() ) { return; }
    const now = performance.now();
    if ( now - lastMapCheck < MAP_CHECK_GAP_MS ) {
      if ( !mapTrailTimer ) {
        mapTrailTimer = setTimeout( () => { mapTrailTimer = 0; checkMaps(); }, MAP_CHECK_GAP_MS );
      }
      return;
    }
    lastMapCheck = now;

    const present = mapCards.length > 0;
    if ( present && !mapCardsWerePresent ) {
      mapCardsWerePresent = true;
      loadMapStats(); // cards acabaram de aparecer: confere os times da partida
    } else if ( !present && mapCardsWerePresent ) {
      mapCardsWerePresent = false;
    } else if ( present ) {
      renderMapStats(); // idempotente: só escreve se algo mudou
    }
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

  function onMutations() {
    checkReady();
    checkMaps();
  }

  function ensureObserver() {
    const needed = settings.autoReady || settings.readySound || settings.mapStats;
    if ( needed && !observer && document.body ) {
      observer = new MutationObserver( onMutations );
      observer.observe( document.body, { childList: true, subtree: true } );
      onMutations();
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
    if ( !settings.mapStats ) {
      mapLoadSeq++;
      mapState = null;
      mapCardsWerePresent = false;
      clearMapStats();
    } else if ( document.body ) {
      checkMaps();
    }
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
