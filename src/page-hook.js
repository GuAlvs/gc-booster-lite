/*
 * Roda no contexto da página (world MAIN) em document_start.
 *
 * Captura o KDR dos jogadores a partir de:
 *   - resposta HTTP de /lobbyBeta/listRooms (fetch ou XHR);
 *   - frames binários de sala do WebSocket da GC.
 * e desenha os badges de KDR sobre os avatares. Também guarda nick/level/sala de cada
 * jogador para o modal de comparação de times (sem nenhuma requisição extra à GC).
 *
 * Regras de performance:
 *   - Os ganchos de rede só fazem uma comparação de string por requisição; nada é
 *     clonado/decodificado se a URL não for a da lista de salas.
 *   - Nenhum trabalho de DOM acontece dentro do MutationObserver: ele só marca "sujo".
 *     A renderização roda no máximo a cada RENDER_INTERVAL_MS e só escreve no DOM
 *     quando o valor mudou (escritas idempotentes não reativam o observer em loop).
 *   - Aba escondida não renderiza; renderiza uma vez quando volta a ficar visível.
 */
( () => {
  'use strict';
  if ( window.__gclHookInstalled ) { return; }
  window.__gclHookInstalled = true;

  const proto = window.__gclProto;
  const LIST_ROOMS = '/lobbyBeta/listRooms';
  const RENDER_INTERVAL_MS = 400;
  const MAX_PLAYERS_CACHED = 4000;
  const WRAPPER_PREFIX = 'player-trigger-wrapper-';

  // null = ainda não recebemos a configuração; nesse intervalo capturamos os dados
  // (barato) para não perder a primeira lista de salas.
  const cfg = { kdr: null, roomAvg: null, compare: null, me: null };

  const kdrById = new Map();
  const infoById = new Map(); // id -> { name, level }
  const rooms = new Map(); // roomId -> { ids: string[], admin: string|null }
  const roomOfPlayer = new Map(); // id -> roomId
  const MAX_ROOMS_CACHED = 600;
  let dataVersion = 0;

  // ------------------------------------------------------------------ dados

  function validKdr( k ) {
    return typeof k === 'number' && Number.isFinite( k ) && k >= 0 && k < 100;
  }

  function setKdr( id, kdr ) {
    if ( !id || !validKdr( kdr ) ) { return false; }
    const key = String( id );
    if ( kdrById.get( key ) === kdr ) { return false; }
    kdrById.delete( key ); // reinsere no fim (LRU simples)
    kdrById.set( key, kdr );
    if ( kdrById.size > MAX_PLAYERS_CACHED ) {
      const oldest = kdrById.keys().next().value;
      kdrById.delete( oldest );
    }
    return true;
  }

  function capturing() {
    return cfg.kdr !== false || cfg.compare !== false;
  }

  function active() {
    return Boolean( cfg.kdr || cfg.compare );
  }

  function setInfo( id, name, level ) {
    if ( !id ) { return false; }
    const key = String( id );
    const old = infoById.get( key );
    const next = {
      name: name || old?.name || null,
      level: Number.isInteger( level ) && level >= 0 ? level : ( old?.level ?? null )
    };
    if ( old && old.name === next.name && old.level === next.level ) { return false; }
    infoById.delete( key );
    infoById.set( key, next );
    if ( infoById.size > MAX_PLAYERS_CACHED ) { infoById.delete( infoById.keys().next().value ); }
    return true;
  }

  function setRoom( roomId, ids, admin ) {
    const key = String( roomId );
    const old = rooms.get( key );
    if ( old ) {
      for ( const id of old.ids ) {
        if ( roomOfPlayer.get( id ) === key ) { roomOfPlayer.delete( id ); }
      }
    }
    rooms.delete( key );
    rooms.set( key, { ids, admin: admin ? String( admin ) : ( old?.admin ?? null ) } );
    for ( const id of ids ) { roomOfPlayer.set( id, key ); }
    if ( rooms.size > MAX_ROOMS_CACHED ) {
      const oldest = rooms.keys().next().value;
      for ( const id of rooms.get( oldest ).ids ) {
        if ( roomOfPlayer.get( id ) === oldest ) { roomOfPlayer.delete( id ); }
      }
      rooms.delete( oldest );
    }
  }

  function toLevel( raw ) {
    const n = Number( raw );
    return Number.isInteger( n ) && n >= 0 && n <= 25 ? n : null;
  }

  function ingestListRooms( data ) {
    const lobbys = data?.lobbyList?.lobbys;
    if ( !lobbys || typeof lobbys !== 'object' ) { return; }
    for ( const roomId in lobbys ) {
      const room = lobbys[roomId];
      const members = room?.members;
      if ( !members ) { continue; }
      const ids = [];
      for ( const playerId in members ) {
        const m = members[playerId] || {};
        ids.push( String( playerId ) );
        setInfo( playerId, m.nick, toLevel( m.level ) );
        const raw = m.kdr;
        if ( raw !== null && raw !== undefined && raw !== '' ) { setKdr( playerId, Number( raw ) ); }
      }
      setRoom( roomId, ids, room.idadmin );
    }
    dataVersion++;
    requestRender();
  }

  function ingestSocketFrame( u8 ) {
    const room = proto.decodeRoom( u8 );
    if ( !room ) { return; }
    const ids = [];
    for ( const p of room.players ) {
      if ( !p.id ) { continue; }
      ids.push( p.id );
      setKdr( p.id, p.kdr );
      setInfo( p.id, p.name, toLevel( p.level ) );
    }
    setRoom( room.roomId, ids, null );
    dataVersion++;
    requestRender();
  }

  // ------------------------------------------------------------------ ganchos de rede

  const nativeFetch = window.fetch;
  if ( typeof nativeFetch === 'function' ) {
    window.fetch = function ( input, init ) {
      const promise = nativeFetch.call( this, input, init );
      if ( capturing() ) {
        let url = '';
        if ( typeof input === 'string' ) { url = input; }
        else if ( input && typeof input.url === 'string' ) { url = input.url; }
        else if ( input && typeof input.href === 'string' ) { url = input.href; }
        if ( url.includes( LIST_ROOMS ) ) {
          promise
            .then( res => ( res.ok ? res.clone().json() : null ) )
            .then( json => { if ( json ) { ingestListRooms( json ); } } )
            .catch( () => {} );
        }
      }
      return promise;
    };
  }

  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function ( method, url ) {
    if ( capturing() && String( url ).includes( LIST_ROOMS ) && !this.__gclWatched ) {
      this.__gclWatched = true;
      this.addEventListener( 'load', function () {
        if ( !capturing() || this.status < 200 || this.status >= 300 ) { return; }
        try {
          const body = this.responseType === 'json' ? this.response : JSON.parse( this.responseText );
          ingestListRooms( body );
        } catch ( _e ) { /* resposta inesperada */ }
      } );
    }
    return nativeOpen.apply( this, arguments );
  };

  function onSocketMessage( event ) {
    if ( !capturing() ) { return; }
    const data = event.data;
    if ( data instanceof ArrayBuffer ) {
      ingestSocketFrame( new Uint8Array( data ) );
    } else if ( data instanceof Blob && data.size < 512 * 1024 ) {
      data.arrayBuffer().then( buf => ingestSocketFrame( new Uint8Array( buf ) ), () => {} );
    }
  }

  const NativeWebSocket = window.WebSocket;
  if ( typeof NativeWebSocket === 'function' ) {
    window.WebSocket = new Proxy( NativeWebSocket, {
      construct( target, args, newTarget ) {
        const socket = Reflect.construct( target, args, newTarget );
        try { socket.addEventListener( 'message', onSocketMessage ); } catch ( _e ) { /* ignore */ }
        return socket;
      }
    } );
  }

  // ------------------------------------------------------------------ renderização

  let renderTimer = 0;
  let lastRender = 0;
  let observer = null;

  function requestRender() {
    if ( !active() || renderTimer || document.hidden ) { return; }
    const wait = Math.max( 0, RENDER_INTERVAL_MS - ( performance.now() - lastRender ) );
    renderTimer = setTimeout( runRender, wait );
  }

  function runRender() {
    renderTimer = 0;
    if ( !active() || !document.body ) { return; }
    if ( document.hidden ) { return; } // volta pelo visibilitychange
    lastRender = performance.now();
    if ( cfg.kdr ) {
      renderPlayerBadges();
      renderTeamBadges();
      if ( cfg.roomAvg ) {
        renderRoomAverages();
        renderMyRoomAverage();
      }
    }
    if ( cfg.compare ) { renderCompareButtons(); }
    refreshCompareModal();
  }

  function tier( k ) {
    if ( k < 0.8 ) { return 'bad'; }
    if ( k < 1.0 ) { return 'low'; }
    if ( k < 1.2 ) { return 'ok'; }
    return 'good';
  }

  function upsertBadge( host, className, kdr, title ) {
    const text = kdr.toFixed( 2 );
    let badge = null;
    for ( let c = host.lastElementChild; c; c = c.previousElementSibling ) {
      if ( c.classList.contains( className ) ) { badge = c; break; }
    }
    if ( !badge ) {
      badge = document.createElement( 'span' );
      badge.className = className;
      host.appendChild( badge );
    }
    if ( badge.textContent !== text ) {
      badge.textContent = text;
      badge.dataset.tier = tier( kdr );
      badge.title = title ? `${title}: ${text}` : `KDR: ${text}`;
    }
    return badge;
  }

  const AVATAR_SELECTOR = 'img[src*="/avatar/"], [class*="Avatar"], [class*="avatar"]';

  function renderPlayerBadges() {
    // querySelectorAll com prefixo de id: uma varredura por passada.
    const wrappers = document.querySelectorAll( `[id^="${WRAPPER_PREFIX}"]` );
    // A GC repete o mesmo id em mais de um elemento da linha do jogador (foto e nome).
    // Se algum deles tem o avatar, só esses recebem o badge.
    const hasAvatar = new Array( wrappers.length );
    const idWithAvatar = new Set();
    for ( let i = 0; i < wrappers.length; i++ ) {
      hasAvatar[i] = Boolean( wrappers[i].querySelector( AVATAR_SELECTOR ) );
      if ( hasAvatar[i] ) { idWithAvatar.add( wrappers[i].id ); }
    }
    for ( let i = 0; i < wrappers.length; i++ ) {
      const w = wrappers[i];
      if ( !hasAvatar[i] && idWithAvatar.has( w.id ) ) {
        const stray = w.querySelector( ':scope > .gcl-kdr' );
        if ( stray ) { stray.remove(); w.classList.remove( 'gcl-kdr-host' ); }
        continue;
      }
      const kdr = kdrById.get( w.id.slice( WRAPPER_PREFIX.length ) );
      if ( kdr === undefined ) { continue; }
      if ( !w.classList.contains( 'gcl-kdr-host' ) ) { w.classList.add( 'gcl-kdr-host' ); }
      upsertBadge( w, 'gcl-kdr', kdr );
    }
  }

  // Lista de integrantes da sua sala (sidebar), que nem sempre usa o wrapper do avatar.
  const TEAM_SELECTOR = '.MyRoomPlayers .player, [id^="integrantesLobby"] .player';
  const PLAYER_HREF = /\/(?:player|jogador)\/(\d+)/;

  function renderTeamBadges() {
    const rows = document.querySelectorAll( TEAM_SELECTOR );
    for ( let i = 0; i < rows.length; i++ ) {
      const row = rows[i];
      if ( row.querySelector( `[id^="${WRAPPER_PREFIX}"]` ) ) { continue; } // já coberto acima
      const link = row.querySelector( 'a[href*="/player/"], a[href*="/jogador/"]' );
      const m = link && PLAYER_HREF.exec( link.getAttribute( 'href' ) || '' );
      if ( !m ) { continue; }
      if ( document.getElementById( WRAPPER_PREFIX + m[1] ) ) { continue; } // KDR já está sobre a foto
      const kdr = kdrById.get( m[1] );
      if ( kdr === undefined ) { continue; }
      const host = row.querySelector( '[class*="badges__"]' ) || row;
      upsertBadge( host, 'gcl-kdr-inline', kdr );
    }
  }

  function renderRoomAverages() {
    const cards = document.querySelectorAll( '[id^="roomCardWrapper-"]' );
    for ( let i = 0; i < cards.length; i++ ) {
      const card = cards[i];
      const wrappers = card.querySelectorAll( `[id^="${WRAPPER_PREFIX}"]` );
      const seen = new Set(); // o mesmo jogador pode aparecer em mais de um elemento
      let sum = 0;
      let n = 0;
      for ( let j = 0; j < wrappers.length; j++ ) {
        const id = wrappers[j].id.slice( WRAPPER_PREFIX.length );
        if ( seen.has( id ) ) { continue; }
        seen.add( id );
        const k = kdrById.get( id );
        if ( k !== undefined && k > 0 ) { sum += k; n++; }
      }
      if ( !n ) { continue; }
      const host = card.querySelector( '.CardHeader__title-row' ) || card.querySelector( '.CardHeader' );
      if ( !host ) { continue; } // sem cabeçalho conhecido: melhor não desenhar do que cair numa linha de jogador
      if ( host.classList.contains( 'CardHeader__title-row' ) && !host.classList.contains( 'gcl-avg-host' ) ) {
        host.classList.add( 'gcl-avg-host' );
      }
      upsertBadge( host, 'gcl-kdr-avg', sum / n, 'KDR médio' );
    }
  }

  // KDR médio da SUA sala (barra lateral): uma linha logo acima do primeiro jogador.
  const OUTSIDE_SIDEBAR = '[id^="roomCardWrapper-"], li[id^="challenge_"], .LobbyChallengeCard__item, .gcl-cmp-overlay';

  function sidebarWrapper( id ) {
    const list = document.querySelectorAll( `[id="${WRAPPER_PREFIX}${id}"]` );
    for ( let i = 0; i < list.length; i++ ) {
      if ( !list[i].closest( OUTSIDE_SIDEBAR ) ) { return list[i]; }
    }
    return null;
  }

  function mySidebarWrappers() {
    const team = getMyTeam();
    let found = team ? team.ids.map( sidebarWrapper ).filter( Boolean ) : [];
    if ( found.length < 2 && cfg.me ) {
      // Dados da sala ainda não chegaram: usa os avatares vizinhos ao seu na barra lateral.
      const mine = sidebarWrapper( cfg.me );
      for ( let node = mine?.parentElement, depth = 0; node && depth < 8; node = node.parentElement, depth++ ) {
        const inside = [ ...node.querySelectorAll( `[id^="${WRAPPER_PREFIX}"]` ) ].filter( w => !w.closest( OUTSIDE_SIDEBAR ) );
        const unique = [ ...new Map( inside.map( w => [ w.id, w ] ) ).values() ];
        if ( unique.length >= 2 ) { found = unique; break; }
      }
    }
    return found;
  }

  function renderMyRoomAverage() {
    const wrappers = mySidebarWrappers();
    let sum = 0;
    let n = 0;
    for ( const w of wrappers ) {
      const k = kdrById.get( w.id.slice( WRAPPER_PREFIX.length ) );
      if ( k !== undefined && k > 0 ) { sum += k; n++; }
    }
    const existing = document.querySelector( '.gcl-myroom-avg' );
    if ( wrappers.length < 2 || !n ) {
      if ( existing ) { existing.remove(); }
      return;
    }
    // Linha do primeiro jogador = filho do ancestral comum que contém o primeiro avatar.
    let common = wrappers[0].parentElement;
    while ( common && !wrappers.every( w => common.contains( w ) ) ) { common = common.parentElement; }
    if ( !common ) { return; }
    let firstRow = wrappers[0];
    while ( firstRow.parentElement !== common ) { firstRow = firstRow.parentElement; }
    for ( const w of wrappers ) {
      let row = w;
      while ( row.parentElement !== common ) { row = row.parentElement; }
      if ( row.compareDocumentPosition( firstRow ) & Node.DOCUMENT_POSITION_FOLLOWING ) { firstRow = row; }
    }

    let line = existing;
    if ( !line || line.nextElementSibling !== firstRow ) {
      if ( line ) { line.remove(); }
      line = document.createElement( 'div' );
      line.className = 'gcl-ui gcl-myroom-avg';
      const label = document.createElement( 'span' );
      label.className = 'gcl-myroom-avg-label';
      label.textContent = 'KDR médio da sala';
      line.appendChild( label );
      firstRow.before( line );
    }
    upsertBadge( line, 'gcl-kdr-avg', sum / n, 'KDR médio da sala' );
  }

  function clearBadges() {
    document.querySelectorAll( '.gcl-kdr, .gcl-kdr-avg, .gcl-kdr-inline, .gcl-myroom-avg' ).forEach( el => el.remove() );
    document.querySelectorAll( '.gcl-kdr-host, .gcl-avg-host' )
      .forEach( el => el.classList.remove( 'gcl-kdr-host', 'gcl-avg-host' ) );
  }

  function startObserver() {
    if ( observer || !document.body ) { return; }
    // O callback não toca no DOM: só agenda uma renderização (com throttle).
    observer = new MutationObserver( requestRender );
    observer.observe( document.body, { childList: true, subtree: true } );
  }

  function stopObserver() {
    if ( observer ) { observer.disconnect(); observer = null; }
    if ( renderTimer ) { clearTimeout( renderTimer ); renderTimer = 0; }
  }

  function applyConfig() {
    if ( active() ) {
      if ( document.body ) {
        startObserver();
        requestRender();
      } else {
        document.addEventListener( 'DOMContentLoaded', () => { if ( active() ) { startObserver(); requestRender(); } },
          { once: true } );
      }
    } else {
      stopObserver();
      kdrById.clear();
      infoById.clear();
      rooms.clear();
      roomOfPlayer.clear();
    }
    if ( !document.body ) { return; }
    if ( !cfg.kdr ) { clearBadges(); }
    if ( cfg.kdr && !cfg.roomAvg ) {
      document.querySelectorAll( '.gcl-kdr-avg, .gcl-myroom-avg' ).forEach( el => el.remove() );
    }
    if ( !cfg.compare ) {
      removeCompareButtons();
      closeCompareModal();
    }
  }

  // ------------------------------------------------------------------ comparação de times
  //
  // Quando você está numa sala como dono, cada sala que dá para desafiar e cada desafio
  // recebido ganha um botão "Comparar". O modal usa só os dados já capturados
  // (lista de salas + WebSocket): nenhuma requisição extra é feita.

  const LEVEL_COLORS = [ '#58597a', '#643284', '#5c2d84', '#532883', '#492381', '#402686', '#2d3a8a', '#2967b0',
    '#2967b0', '#2a7bc2', '#2a8acc', '#3e9cb7', '#53a18b', '#68a761', '#7cac35', '#91b20a', '#bdb700', '#f0bc00',
    '#f89a06', '#f46e12', '#ff0022', '#ff0022' ];
  const CMP_TARGETS = '[id^="roomCardWrapper-"], li[id^="challenge_"], .LobbyChallengeCard__item';
  const MY_ROOM_SELECTOR = '.MyRoomPlayers, [id^="integrantesLobby"]';
  const CLOSE_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" ' +
    'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

  let compareButtonsShown = false;
  let modal = null; // { overlay, body, roomId, source, version }

  function idsFromDom( root ) {
    const ids = new Set();
    root.querySelectorAll( `[id^="${WRAPPER_PREFIX}"]` ).forEach( w => ids.add( w.id.slice( WRAPPER_PREFIX.length ) ) );
    root.querySelectorAll( 'a[href*="/player/"], a[href*="/jogador/"]' ).forEach( a => {
      const m = PLAYER_HREF.exec( a.getAttribute( 'href' ) || '' );
      if ( m ) { ids.add( m[1] ); }
    } );
    return [ ...ids ];
  }

  // Sua sala: pelos dados (sala que contém o seu id) ou, se ainda não chegaram, pelo DOM.
  function getMyTeam() {
    const roomId = cfg.me ? roomOfPlayer.get( cfg.me ) : null;
    if ( roomId && rooms.has( roomId ) ) {
      const room = rooms.get( roomId );
      return { roomId, ids: room.ids, admin: room.admin };
    }
    const box = document.querySelector( MY_ROOM_SELECTOR );
    const ids = box ? idsFromDom( box ) : [];
    if ( !ids.length ) { return null; }
    return { roomId: null, ids, admin: null };
  }

  function amOwner( team ) {
    if ( !team ) { return false; }
    if ( team.admin && cfg.me ) { return team.admin === cfg.me; }
    return true; // sem informação de dono: não esconde o recurso
  }

  function targetRoomId( el ) {
    const id = el.id || '';
    if ( id.startsWith( 'roomCardWrapper-' ) ) { return id.slice( 'roomCardWrapper-'.length ); }
    if ( id.startsWith( 'challenge_' ) ) { return id.slice( 'challenge_'.length ); }
    return null;
  }

  function removeCompareButtons() {
    if ( !compareButtonsShown ) { return; }
    document.querySelectorAll( '.gcl-cmp-btn' ).forEach( b => b.remove() );
    compareButtonsShown = false;
  }

  function renderCompareButtons() {
    const team = getMyTeam();
    if ( !amOwner( team ) ) {
      removeCompareButtons();
      return;
    }
    const mine = new Set( team.ids );
    const targets = document.querySelectorAll( CMP_TARGETS );
    for ( let i = 0; i < targets.length; i++ ) {
      const el = targets[i];
      const roomId = targetRoomId( el );
      if ( roomId && roomId === team.roomId ) { continue; }
      if ( el.matches( '[id^="roomCardWrapper-"]' ) && cfg.me && mine.has( cfg.me ) &&
        el.querySelector( `#${WRAPPER_PREFIX}${cfg.me}` ) ) { continue; } // é a sua sala
      // Só no cabeçalho do card (ou na linha do desafio). Elemento sem cabeçalho não ganha
      // botão: era isso que criava a barra "COMPARAR" larga no topo dos cards.
      const host = el.matches( 'li[id^="challenge_"]' ) ? el :
        el.querySelector( '.CardHeader__title-row' ) || el.querySelector( '.CardHeader' );
      if ( !host ) { continue; }
      // Um botão por card: sobe até o alvo mais externo e confere se já existe algum lá dentro.
      let scope = el;
      for ( let up = scope.parentElement?.closest( CMP_TARGETS ); up; up = up.parentElement?.closest( CMP_TARGETS ) ) {
        scope = up;
      }
      if ( scope.querySelector( '.gcl-cmp-btn' ) ) { continue; }
      const btn = document.createElement( 'button' );
      btn.type = 'button';
      btn.className = 'gcl-ui gcl-cmp-btn';
      btn.textContent = 'Comparar';
      btn.title = 'Comparar o seu time com este';
      // Listener no próprio botão + stopPropagation: o clique não chega ao card da GC
      // (que entraria na sala / abriria o desafio).
      btn.addEventListener( 'click', event => {
        event.preventDefault();
        event.stopPropagation();
        openCompareModal( roomId, el );
      } );
      btn.addEventListener( 'pointerdown', event => event.stopPropagation() );
      host.appendChild( btn );
      compareButtonsShown = true;
    }
  }

  function resolveOpponent( roomId, source, mineSet ) {
    if ( roomId && rooms.has( roomId ) ) { return rooms.get( roomId ).ids.filter( id => !mineSet.has( id ) ); }
    if ( source && source.isConnected ) { return idsFromDom( source ).filter( id => !mineSet.has( id ) ); }
    return [];
  }

  function describeTeam( ids ) {
    const players = ids.map( id => {
      const info = infoById.get( id );
      const kdr = kdrById.get( id );
      return { id, name: info?.name || `#${id}`, level: info?.level ?? null, kdr: kdr ?? null };
    } );
    players.sort( ( a, b ) => ( b.kdr ?? -1 ) - ( a.kdr ?? -1 ) );
    const kdrs = players.filter( p => p.kdr !== null ).map( p => p.kdr );
    const levels = players.filter( p => p.level !== null ).map( p => p.level );
    const avg = list => ( list.length ? list.reduce( ( a, b ) => a + b, 0 ) / list.length : null );
    return { players, avgKdr: avg( kdrs ), avgLevel: avg( levels ), maxKdr: kdrs.length ? Math.max( ...kdrs ) : null };
  }

  function el( tag, className, text ) {
    const node = document.createElement( tag );
    if ( className ) { node.className = className; }
    if ( text !== undefined ) { node.textContent = text; }
    return node;
  }

  function metricRow( label, a, b, digits ) {
    const row = el( 'div', 'gcl-cmp-metric' );
    const fmt = v => ( v === null ? '—' : v.toFixed( digits ) );
    const left = el( 'span', 'gcl-cmp-mval', fmt( a ) );
    const right = el( 'span', 'gcl-cmp-mval gcl-cmp-mval--right', fmt( b ) );
    if ( a !== null && b !== null && Math.abs( a - b ) > 1e-9 ) {
      ( a > b ? left : right ).classList.add( 'gcl-cmp-better' );
    }
    const bar = el( 'div', 'gcl-cmp-split' );
    const share = a !== null && b !== null && a + b > 0 ? ( a / ( a + b ) ) * 100 : 50;
    bar.style.setProperty( '--gcl-share', `${share.toFixed( 1 )}%` );
    const mid = el( 'div', 'gcl-cmp-mid' );
    mid.append( el( 'span', 'gcl-cmp-mlabel', label ), bar );
    row.append( left, mid, right );
    return row;
  }

  function teamColumn( title, team, side ) {
    const col = el( 'div', `gcl-cmp-team gcl-cmp-team--${side}` );
    col.append( el( 'div', 'gcl-cmp-team-title', title ) );
    if ( !team.players.length ) {
      col.append( el( 'div', 'gcl-cmp-empty', 'Sem jogadores identificados' ) );
      return col;
    }
    const list = el( 'ol', 'gcl-cmp-list' );
    for ( const p of team.players ) {
      const li = el( 'li', 'gcl-cmp-player' );
      const lv = el( 'span', 'gcl-cmp-lv', p.level === null ? '?' : String( p.level ) );
      if ( p.level !== null ) { lv.style.setProperty( '--gcl-lv', LEVEL_COLORS[Math.min( 21, p.level )] ); }
      const name = el( 'a', 'gcl-cmp-name', p.name );
      name.href = `/player/${encodeURIComponent( p.id )}`;
      name.target = '_blank';
      name.rel = 'noopener';
      const kdr = el( 'span', 'gcl-cmp-kdr', p.kdr === null ? '—' : p.kdr.toFixed( 2 ) );
      if ( p.kdr !== null ) { kdr.dataset.tier = tier( p.kdr ); }
      li.append( lv, name, kdr );
      list.append( li );
    }
    col.append( list );
    return col;
  }

  function verdict( mine, opp ) {
    if ( mine.avgKdr === null || opp.avgKdr === null ) { return { text: 'Dados insuficientes para comparar', tone: 'neutral' }; }
    const diff = mine.avgKdr - opp.avgKdr;
    if ( Math.abs( diff ) < 0.05 ) { return { text: 'Times equilibrados', tone: 'neutral' }; }
    return diff > 0 ?
      { text: `Vantagem do seu time (+${diff.toFixed( 2 )} de KDR médio)`, tone: 'good' } :
      { text: `Vantagem do adversário (+${( -diff ).toFixed( 2 )} de KDR médio)`, tone: 'bad' };
  }

  function buildCompareBody() {
    const team = getMyTeam();
    const mineIds = team ? team.ids : ( cfg.me ? [ cfg.me ] : [] );
    const mineSet = new Set( mineIds );
    const mine = describeTeam( mineIds );
    const opp = describeTeam( resolveOpponent( modal.roomId, modal.source, mineSet ) );
    const v = verdict( mine, opp );

    const frag = document.createDocumentFragment();
    const summary = el( 'div', 'gcl-cmp-summary' );
    const heads = el( 'div', 'gcl-cmp-heads' );
    heads.append( el( 'span', 'gcl-cmp-side', 'Seu time' ), el( 'span', 'gcl-cmp-side gcl-cmp-side--right', 'Adversário' ) );
    summary.append(
      heads,
      metricRow( 'KDR médio', mine.avgKdr, opp.avgKdr, 2 ),
      metricRow( 'Level médio', mine.avgLevel, opp.avgLevel, 1 ),
      metricRow( 'Melhor KDR', mine.maxKdr, opp.maxKdr, 2 )
    );
    const banner = el( 'div', `gcl-cmp-verdict gcl-cmp-verdict--${v.tone}`, v.text );
    const teams = el( 'div', 'gcl-cmp-teams' );
    teams.append( teamColumn( 'Seu time', mine, 'mine' ), teamColumn( 'Adversário', opp, 'opp' ) );
    frag.append( banner, summary, teams );
    return frag;
  }

  function onModalKey( event ) {
    if ( event.key === 'Escape' ) { closeCompareModal(); }
  }

  function closeCompareModal() {
    if ( !modal ) { return; }
    modal.overlay.remove();
    document.removeEventListener( 'keydown', onModalKey, true );
    modal = null;
  }

  function openCompareModal( roomId, source ) {
    closeCompareModal();
    const overlay = el( 'div', 'gcl-ui gcl-cmp-overlay' );
    const dialog = el( 'div', 'gcl-cmp' );
    dialog.setAttribute( 'role', 'dialog' );
    dialog.setAttribute( 'aria-modal', 'true' );
    dialog.setAttribute( 'aria-labelledby', 'gcl-cmp-title' );
    const header = el( 'div', 'gcl-cmp-header' );
    const titles = el( 'div', 'gcl-cmp-titles' );
    const title = el( 'h2', 'gcl-cmp-title', 'Comparação de times' );
    title.id = 'gcl-cmp-title';
    titles.append( title, el( 'span', 'gcl-cmp-subtitle', roomId ? `Sala ${roomId} · ao vivo` : 'Desafio · ao vivo' ) );
    const close = el( 'button', 'gcl-cmp-close' );
    close.type = 'button';
    close.setAttribute( 'aria-label', 'Fechar' );
    close.title = 'Fechar (Esc)';
    close.innerHTML = CLOSE_SVG;
    close.addEventListener( 'click', closeCompareModal );
    header.append( titles, close );
    const body = el( 'div', 'gcl-cmp-body' );
    dialog.append( header, body );
    overlay.append( dialog );
    overlay.addEventListener( 'click', event => { if ( event.target === overlay ) { closeCompareModal(); } } );
    // Cliques dentro do modal não devem chegar aos handlers da GC.
    overlay.addEventListener( 'pointerdown', event => event.stopPropagation() );
    document.addEventListener( 'keydown', onModalKey, true );

    modal = { overlay, body, roomId, source, version: -1 };
    refreshCompareModal();
    document.body.appendChild( overlay );
    close.focus();
  }

  // Atualiza o conteúdo quando chegam dados novos (lista de salas / WebSocket).
  function refreshCompareModal() {
    if ( !modal || modal.version === dataVersion ) { return; }
    modal.version = dataVersion;
    modal.body.replaceChildren( buildCompareBody() );
  }

  document.addEventListener( 'gcl:cfg', event => {
    try {
      const next = JSON.parse( event.detail );
      cfg.kdr = Boolean( next.kdr );
      cfg.roomAvg = Boolean( next.roomAvg );
      cfg.compare = Boolean( next.compare );
      cfg.me = next.me ? String( next.me ) : null;
      applyConfig();
    } catch ( _e ) { /* ignore */ }
  } );

  document.addEventListener( 'visibilitychange', () => {
    if ( !document.hidden ) { requestRender(); }
  } );

  // Pede a configuração caso o content script já esteja de pé.
  document.dispatchEvent( new CustomEvent( 'gcl:hello' ) );
} )();
