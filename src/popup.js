'use strict';

// Precisa espelhar DEFAULTS de content.js.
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

const inputs = document.querySelectorAll( '[data-key]' );

function showValue( key, value ) {
  const out = document.querySelector( `output[data-for="${key}"]` );
  if ( out ) { out.textContent = value; }
}

function syncDependents() {
  const kdr = document.querySelector( '[data-key="kdrBadges"]' ).checked;
  document.querySelector( '[data-key="roomAvgKdr"]' ).disabled = !kdr;
}

chrome.storage.sync.get( DEFAULTS, settings => {
  inputs.forEach( input => {
    const key = input.dataset.key;
    if ( input.type === 'checkbox' ) {
      input.checked = Boolean( settings[key] );
    } else {
      input.value = settings[key];
      showValue( key, settings[key] );
    }
  } );
  syncDependents();
} );

inputs.forEach( input => {
  const key = input.dataset.key;
  const save = () => {
    const value = input.type === 'checkbox' ? input.checked : Number( input.value );
    chrome.storage.sync.set( { [key]: value } );
    syncDependents();
  };
  if ( input.type === 'range' ) {
    input.addEventListener( 'input', () => showValue( key, input.value ) );
  }
  input.addEventListener( 'change', save );
} );

document.getElementById( 'testSound' ).addEventListener( 'click', () => {
  const volume = Number( document.querySelector( '[data-key="soundVolume"]' ).value ) / 100;
  const ctx = new AudioContext();
  const t0 = ctx.currentTime;
  [ 0, 0.18, 0.36 ].forEach( ( offset, i ) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = i === 2 ? 1175 : 880;
    gain.gain.setValueAtTime( 0.0001, t0 + offset );
    gain.gain.exponentialRampToValueAtTime( Math.max( 0.0002, volume * 0.6 ), t0 + offset + 0.02 );
    gain.gain.exponentialRampToValueAtTime( 0.0001, t0 + offset + 0.15 );
    osc.connect( gain ).connect( ctx.destination );
    osc.start( t0 + offset );
    osc.stop( t0 + offset + 0.16 );
  } );
} );
