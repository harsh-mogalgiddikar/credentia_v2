const dotenv = require('dotenv');
dotenv.config();
const supabase = require('./api/src/supabase');

async function test() {
  try {
    const { data: allDeposits, error } = await supabase
      .from('deposits')
      .select('*');

    if (error) {
      console.error(error);
      return;
    }

    console.log('--- All Deposits rows in Supabase ---');
    console.log(JSON.stringify(allDeposits, null, 2));

  } catch (err) {
    console.error(err);
  }
}

test();
