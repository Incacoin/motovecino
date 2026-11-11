// Crea la llave maestra de las billeteras de la gente (una sola vez).
//   node tools/crear-billeteras.js
// Imprime:
//  - PUNTOS_XPUB: llave PÚBLICA. Va en Render. Con ella el servidor saca la
//    dirección de cada persona, pero no puede mover nada.
//  - Las 12 palabras: guárdalas en papel, fuera de la computadora. Hoy no hacen
//    falta (las monedas no se pueden mover); son por si algún día se necesitan.
const { ethers } = require("ethers");
const w = ethers.HDNodeWallet.createRandom(undefined, "m/44'/60'/0'");
console.log("12 palabras (papel, nunca en GitHub ni en WhatsApp):\n  " + w.mnemonic.phrase);
console.log("\nPUNTOS_XPUB=" + w.neuter().extendedKey);
