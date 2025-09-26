import { app } from "./slackApp.js"; 

(async () => {
  await app.start(process.env.PORT || 3000);
  console.log("⚡️ Mono is running!");
})();
