import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles/base.css";
import "./styles/shell.css";
import "./styles/pages.css";
import "./styles/overlays.css";
import "./styles/gate.css";

// Base (the app as it is) or Solana (devnet): the choice is kept in this browser; #solana in the address opens Solana.
const root = createRoot(document.getElementById("root")!);
// an AI app signing in to Killswitch on Solana (claude.ai, ChatGPT) lands on #sol-connect-app=<request>
if (location.hash === "#solana" || location.hash.startsWith("#sol-connect-app=")) localStorage.setItem("ks.network", "solana");
if (localStorage.getItem("ks.network") === "solana") {
  // Solana's libraries load only for people who use it
  import("./solana/polyfill").then(() => import("./solana/app")).then(({ SolanaApp }) => root.render(<SolanaApp />));
} else {
  root.render(<App />);
  // adding #solana to the address switches at once (a change of hash alone doesn't reload the page)
  addEventListener("hashchange", () => {
    if (location.hash === "#solana") {
      localStorage.setItem("ks.network", "solana");
      location.reload();
    }
  });
}

// installable, with its shell kept for offline; registered beside the app (at /app/ on the site), so it only
// ever looks after the app
if ("serviceWorker" in navigator && !import.meta.env.DEV) navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`);
