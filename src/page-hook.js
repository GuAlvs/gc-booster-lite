/*
 * Roda no contexto da página (world MAIN) em document_start.
 *
 * Captura o KDR dos jogadores a partir de:
 *   - resposta HTTP de /lobbyBeta/listRooms (fetch ou XHR);
 *   - frames binários de sala do WebSocket da GC.
 * e desenha os badges de KDR sobre os avatares.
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
  const cfg = { kdr: null, roomAvg: null };

  const kdrById = new Map();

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
    return cfg.kdr !== false;
  }

  function ingestListRooms( data ) {
    const lobbys = data?.lobbyList?.lobbys;
    if ( !lobbys || typeof lobbys !== 'object' ) { return; }
    let changed = false;
    for ( const roomId in lobbys ) {
      const members = lobbys[roomId]?.members;
      if ( !members ) { continue; }
      for ( const playerId in members ) {
        const raw = members[playerId]?.kdr;
        if ( raw === null || raw === undefined || raw === '' ) { continue; }
        if ( setKdr( playerId, Number( raw ) ) ) { changed = true; }
      }
    }
    if ( changed ) { requestRender(); }
  }

  function ingestSocketFrame( u8 ) {
    const room = proto.decodeRoom( u8 );
    if ( !room ) { return; }
    let changed = false;
    for ( const p of room.players ) {
      if ( setKdr( p.id, p.kdr ) ) { changed = true; }
    }
    if ( changed ) { requestRender(); }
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
    if ( !cfg.kdr || renderTimer || document.hidden ) { return; }
    const wait = Math.max( 0, RENDER_INTERVAL_MS - ( performance.now() - lastRender ) );
    renderTimer = setTimeout( runRender, wait );
  }

  function runRender() {
    renderTimer = 0;
    if ( !cfg.kdr || !document.body ) { return; }
    if ( document.hidden ) { return; } // volta pelo visibilitychange
    lastRender = performance.now();
    renderPlayerBadges();
    renderTeamBadges();
    if ( cfg.roomAvg ) { renderRoomAverages(); }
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

  function renderPlayerBadges() {
    // getElementsByClassName/querySelectorAll com prefixo de id: uma varredura por passada.
    const wrappers = document.querySelectorAll( `[id^="${WRAPPER_PREFIX}"]` );
    for ( let i = 0; i < wrappers.length; i++ ) {
      const w = wrappers[i];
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
      let sum = 0;
      let n = 0;
      for ( let j = 0; j < wrappers.length; j++ ) {
        const k = kdrById.get( wrappers[j].id.slice( WRAPPER_PREFIX.length ) );
        if ( k !== undefined && k > 0 ) { sum += k; n++; }
      }
      if ( !n ) { continue; }
      const host = card.querySelector( '.CardHeader__title-row' ) ||
        card.querySelector( '.CardHeader' ) || card.firstElementChild;
      if ( !host ) { continue; }
      if ( host.classList.contains( 'CardHeader__title-row' ) && !host.classList.contains( 'gcl-avg-host' ) ) {
        host.classList.add( 'gcl-avg-host' );
      }
      upsertBadge( host, 'gcl-kdr-avg', sum / n, 'KDR médio' );
    }
  }

  function clearBadges() {
    document.querySelectorAll( '.gcl-kdr, .gcl-kdr-avg, .gcl-kdr-inline' ).forEach( el => el.remove() );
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
    if ( cfg.kdr ) {
      if ( document.body ) {
        startObserver();
        requestRender();
      } else {
        document.addEventListener( 'DOMContentLoaded', () => { if ( cfg.kdr ) { startObserver(); requestRender(); } },
          { once: true } );
      }
    } else {
      stopObserver();
      kdrById.clear();
      if ( document.body ) { clearBadges(); }
    }
    if ( cfg.kdr && !cfg.roomAvg && document.body ) {
      document.querySelectorAll( '.gcl-kdr-avg' ).forEach( el => el.remove() );
    }
  }

  document.addEventListener( 'gcl:cfg', event => {
    try {
      const next = JSON.parse( event.detail );
      cfg.kdr = Boolean( next.kdr );
      cfg.roomAvg = Boolean( next.roomAvg );
      applyConfig();
    } catch ( _e ) { /* ignore */ }
  } );

  document.addEventListener( 'visibilitychange', () => {
    if ( !document.hidden ) { requestRender(); }
  } );

  // Pede a configuração caso o content script já esteja de pé.
  document.dispatchEvent( new CustomEvent( 'gcl:hello' ) );
} )();
