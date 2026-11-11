// Publica el contrato Moneda MotoVecino (chain/MonedaMotoVecino.sol, ya
// compilado en chain/MonedaMotoVecino.json) en la red que digas.
//   PUNTOS_RPC_URL=...  PUNTOS_DEPLOY_KEY=0x...  PUNTOS_MINTER_ADDRESS=0x...  node tools/deploy-moneda.js
// La llave va en la terminal, NUNCA en el código ni en GitHub. Al terminar
// imprime la dirección del contrato para ponerla en PUNTOS_CONTRACT (Render).
const { ethers } = require("ethers");
const { abi, bytecode } = require("../chain/MonedaMotoVecino.json");

(async () => {
  const rpc = process.env.PUNTOS_RPC_URL, key = process.env.PUNTOS_DEPLOY_KEY, minter = process.env.PUNTOS_MINTER_ADDRESS;
  if (!rpc || !key || !ethers.isAddress(minter || "")) throw new Error("Faltan PUNTOS_RPC_URL, PUNTOS_DEPLOY_KEY o PUNTOS_MINTER_ADDRESS");
  const provider = new ethers.JsonRpcProvider(rpc);
  const net = await provider.getNetwork();
  // Mismas redes de dinero real que la app (puntosChain.js): BSC 56, Polygon 137, Ethereum 1.
  const REALES = new Set([1n, 56n, 137n]);
  if (REALES.has(net.chainId) && process.env.CONFIRMO_RED_REAL !== "si") throw new Error(`Red ${net.chainId} = dinero de verdad. Primero el abogado; si ya, CONFIRMO_RED_REAL=si`);
  const wallet = new ethers.Wallet(key, provider);
  console.log("Red", net.chainId.toString(), "· publica", wallet.address, "· saldo", ethers.formatEther(await provider.getBalance(wallet.address)));
  const c = await new ethers.ContractFactory(abi, bytecode, wallet).deploy(minter);
  await c.waitForDeployment();
  console.log("Contrato publicado:", await c.getAddress());
  console.log("Tx:", c.deploymentTransaction().hash);
})().catch((e) => { console.error(e.shortMessage || e.message); process.exit(1); });
