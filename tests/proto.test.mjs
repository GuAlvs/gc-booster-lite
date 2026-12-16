// Testa o decodificador de frames de sala: node tests/proto.test.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const code = readFileSync( new URL( '../src/proto.js', import.meta.url ), 'utf8' );
const ctx = { TextDecoder, DataView, Number, String, Math };
vm.createContext( ctx );
vm.runInContext( `${code};globalThis.out = __gclProto;`, ctx );
const { decodeRoom } = ctx.out;

// --- encoder mínimo só para gerar os casos de teste
const varint = n => { const o = []; do { let b = n % 128; n = Math.floor( n / 128 ); if ( n ) { b |= 128; } o.push( b ); } while ( n ); return o; };
const key = ( f, w ) => varint( f * 8 + w );
const vField = ( f, v ) => [ ...key( f, 0 ), ...varint( v ) ];
const lField = ( f, bytes ) => [ ...key( f, 2 ), ...varint( bytes.length ), ...bytes ];
const sField = ( f, s ) => lField( f, [ ...Buffer.from( s, 'utf8' ) ] );
const fField = ( f, x ) => { const b = Buffer.alloc( 4 ); b.writeFloatLE( x ); return [ ...key( f, 5 ), ...b ]; };

const player = ( id, name, level, kdr ) => [ ...vField( 1, id ), ...sField( 2, name ), ...sField( 4, 'BR' ),
  ...vField( 5, level ), ...fField( 11, kdr ), ...sField( 14, '7656119' ) ];
const room = [ ...vField( 1, 987654 ), ...lField( 14, player( 2841710, 'Soren;)', 15, 1.25 ) ),
  ...lField( 14, player( 12, 'Zé Ação', 3, 0.7 ) ), ...sField( 20, 'de_mirage' ), ...sField( 21, 'csgo' ) ];
const frame = Uint8Array.from( [ ...vField( 3, 1 ), ...sField( 7, 'noise' ), ...lField( 36, room ) ] );

const r = decodeRoom( frame );
assert.equal( r.roomId, '987654' );
assert.equal( r.map, 'de_mirage' );
assert.equal( r.game, 'csgo' );
assert.equal( r.players.length, 2 );
assert.equal( r.players[0].id, '2841710' );
assert.equal( r.players[0].name, 'Soren;)' );
assert.equal( r.players[0].level, 15 );
assert.ok( Math.abs( r.players[0].kdr - 1.25 ) < 1e-6 );
assert.equal( r.players[1].name, 'Zé Ação' );
assert.ok( Math.abs( r.players[1].kdr - 0.7 ) < 1e-6 );

// frame dentro de um buffer maior (byteOffset != 0) — DataView precisa respeitar o offset
const big = new Uint8Array( frame.length + 7 );
big.set( frame, 7 );
assert.equal( decodeRoom( big.subarray( 7 ) ).players[0].id, '2841710' );

// frames que não são de sala / lixo não podem lançar
assert.equal( decodeRoom( Uint8Array.from( [ ...vField( 3, 1 ), ...sField( 7, 'x' ) ] ) ), null );
assert.equal( decodeRoom( Uint8Array.from( Buffer.from( '{"type":"ping"}' ) ) ), null );
assert.equal( decodeRoom( Uint8Array.from( [ 0xff, 0xff, 0xff ] ) ), null );
assert.equal( decodeRoom( new Uint8Array( 0 ) ), null );
assert.equal( decodeRoom( Uint8Array.from( [ ...key( 36, 2 ), 50, 1, 2 ] ) ), null ); // truncado

// desempenho: 20 mil frames
const t = performance.now();
for ( let i = 0; i < 20000; i++ ) { decodeRoom( frame ); }
const ms = performance.now() - t;
console.log( `ok — 20000 frames em ${ms.toFixed( 1 )}ms (${( ms / 20000 * 1000 ).toFixed( 2 )}µs/frame)` );
