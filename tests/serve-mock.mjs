// Servidor estático mínimo para a lobby simulada: node tests/serve-mock.mjs
// /lobby/  -> tests/mock-lobby.html     /src/* -> src/*
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath( new URL( '..', import.meta.url ) );
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const port = Number( process.env.PORT || 8765 );

createServer( async ( req, res ) => {
  const path = new URL( req.url, 'http://x' ).pathname;
  let file;
  if ( path === '/lobby/' || path === '/lobby' ) { file = join( root, 'tests', 'mock-lobby.html' ); }
  else if ( path.startsWith( '/src/' ) ) { file = normalize( join( root, path ) ); }
  if ( !file || !file.startsWith( root ) ) { res.writeHead( 404 ).end(); return; }
  try {
    const body = await readFile( file );
    res.writeHead( 200, { 'Content-Type': types[extname( file )] || 'application/octet-stream' } ).end( body );
  } catch {
    res.writeHead( 404 ).end();
  }
} ).listen( port, '127.0.0.1', () => console.log( `mock em http://localhost:${port}/lobby/` ) );
