const algosdk = require('algosdk');
const dotenv = require('dotenv');
dotenv.config();

const server = process.env.ALGOD_SERVER || 'https://testnet-api.algonode.cloud';
const port = process.env.ALGOD_PORT || '443';
const token = process.env.ALGOD_TOKEN || '';

const client = new algosdk.Algodv2(token, server, port);

async function checkBalances() {
  const lender = 'KVKLZCZCB33QF2LGWK3D6HTTDEQDF4RZ5LF7G32LDG4OX3DO64M7WUDPJI';
  const platform = 'CFZRI425PCKOE7PN3ICOQLFHXQMB2FLM45BYLEHXVLFHIQCU2NDCFKIHM4';
  
  try {
    console.log('Fetching on-chain balances from Algorand Testnet...');
    
    const lenderInfo = await client.accountInformation(lender).do();
    const platformInfo = await client.accountInformation(platform).do();

    const lenderAmt = Number(lenderInfo.amount);
    const platformAmt = Number(platformInfo.amount);

    console.log(`Lender Balance: ${lenderAmt} microALGO (${lenderAmt / 1_000_000} ALGO)`);
    console.log(`Platform Balance: ${platformAmt} microALGO (${platformAmt / 1_000_000} ALGO)`);
  } catch (err) {
    console.error('Error fetching balances:', err);
  }
}

checkBalances();
