/*
 * Decodificador Protobuf mínimo para os frames de sala do WebSocket da GamersClub.
 *
 * Mapa de campos baseado no trabalho de Caio Felipe (gc-socket-decoder.js, licença MIT,
 * projeto gamersclub-booster). Reescrito para não alocar: usa subarray (sem cópia),
 * varint em Number (sem BigInt) e sai cedo quando o frame não é de sala.
 *
 *   raiz.36 (len)  -> sala
 *     sala.1  (varint) room_id
 *     sala.14 (len)    jogador (repetido)
 *       jogador.1  (varint) id
 *       jogador.2  (len)    nome
 *       jogador.5  (varint) level
 *       jogador.11 (fixed32 float) kdr
 *     sala.20 (len) mapa
 *     sala.21 (len) jogo
 */
// eslint-disable-next-line no-unused-vars
var __gclProto = ( () => {
  'use strict';

  const utf8 = new TextDecoder();

  // Lê varint como Number. IDs da GC cabem com folga em 2^53.
  function readVarint( buf, st ) {
    let result = 0;
    let mul = 1;
    for ( let i = 0; i < 10; i++ ) {
      if ( st.p >= buf.length ) { return -1; }
      const byte = buf[st.p++];
      result += ( byte & 0x7f ) * mul;
      if ( ( byte & 0x80 ) === 0 ) { return result; }
      mul *= 128;
    }
    return -1;
  }

  // Percorre os campos de um bloco chamando visit(field, wire, start, end, varintValue).
  // Retorna false se o bloco estiver malformado.
  function walk( buf, start, end, visit ) {
    const st = { p: start };
    while ( st.p < end ) {
      const tag = readVarint( buf, st );
      if ( tag <= 0 ) { return false; }
      const field = Math.floor( tag / 8 );
      const wire = tag % 8;
      if ( wire === 0 ) {
        const v = readVarint( buf, st );
        if ( v < 0 ) { return false; }
        if ( visit( field, 0, 0, 0, v ) === false ) { return true; }
      } else if ( wire === 2 ) {
        const len = readVarint( buf, st );
        if ( len < 0 || st.p + len > end ) { return false; }
        const s = st.p;
        st.p += len;
        if ( visit( field, 2, s, s + len, 0 ) === false ) { return true; }
      } else if ( wire === 5 ) {
        if ( st.p + 4 > end ) { return false; }
        const s = st.p;
        st.p += 4;
        if ( visit( field, 5, s, s + 4, 0 ) === false ) { return true; }
      } else if ( wire === 1 ) {
        if ( st.p + 8 > end ) { return false; }
        st.p += 8;
      } else {
        return false;
      }
    }
    return st.p === end;
  }

  function readFloat32( buf, start ) {
    const view = new DataView( buf.buffer, buf.byteOffset + start, 4 );
    const v = view.getFloat32( 0, true );
    return Number.isFinite( v ) ? v : null;
  }

  function decodePlayer( buf, start, end ) {
    const p = { id: null, name: null, level: null, kdr: null };
    walk( buf, start, end, ( field, wire, s, e, v ) => {
      if ( field === 1 && wire === 0 ) { p.id = String( v ); }
      else if ( field === 2 && wire === 2 ) { p.name = utf8.decode( buf.subarray( s, e ) ); }
      else if ( field === 5 && wire === 0 ) { p.level = v; }
      else if ( field === 11 && wire === 5 ) { p.kdr = readFloat32( buf, s ); }
    } );
    return p;
  }

  /**
   * @param {Uint8Array} buf
   * @returns {{roomId:string, players:Array, map:string|null, game:string|null}|null}
   */
  function decodeRoom( buf ) {
    let roomStart = -1;
    let roomEnd = -1;
    const ok = walk( buf, 0, buf.length, ( field, wire, s, e ) => {
      if ( field === 36 && wire === 2 ) {
        roomStart = s;
        roomEnd = e;
        return false;
      }
    } );
    if ( !ok || roomStart < 0 ) { return null; }

    const room = { roomId: null, players: [], map: null, game: null };
    walk( buf, roomStart, roomEnd, ( field, wire, s, e, v ) => {
      if ( field === 1 && wire === 0 ) { room.roomId = String( v ); }
      else if ( field === 14 && wire === 2 ) { room.players.push( decodePlayer( buf, s, e ) ); }
      else if ( field === 20 && wire === 2 ) { room.map = utf8.decode( buf.subarray( s, e ) ); }
      else if ( field === 21 && wire === 2 ) { room.game = utf8.decode( buf.subarray( s, e ) ); }
    } );
    return room.roomId ? room : null;
  }

  return { decodeRoom };
} )();
