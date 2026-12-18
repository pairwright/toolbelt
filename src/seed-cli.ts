// Reset the database to the demo data: `npm run seed -- --reset`
import { rmSync } from "node:fs";
import { loadConfig } from "./config.ts";
import { Store } from "./db/store.ts";
import { BackOffice } from "./domain/backoffice.ts";
import { LoggingSmsSender } from "./sms/sender.ts";
import { seedDemo } from "./seed.ts";

const config = loadConfig();
if (process.argv.includes("--reset")) {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(config.databasePath + suffix, { force: true });
}
const store = new Store(config.databasePath);
const bo = new BackOffice({ store, config, sms: new LoggingSmsSender(store, config.twilio.phoneNumber), countryCode: config.business.countryCallingCode });
console.log(seedDemo(store, bo) ? `Seeded ${config.databasePath}` : "Database already has data; use --reset to start over.");
store.close();
