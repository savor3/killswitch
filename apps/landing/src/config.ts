// Where the page's links go. The web app runs on Sepolia (testnet) for now, at /app/ on the site's own
// address (the dev server's web app is on port 5175). Sharing the address lets the site see a connected wallet.
export const APP_URL = import.meta.env.DEV ? "http://localhost:5175/" : "/app/";
export const GITHUB_URL = "https://github.com/savor3/killswitch";
// whitepaper v1.1 (with the $KILL chapter), served by the site itself from public/
export const WHITEPAPER_URL = "/killswitch-whitepaper.pdf";
export const DOCS_URL = "/docs";
export const PRESALE_URL = "/presale";

// The $KILL pre-sale. `committed` is in USD: set it by hand, or wire it to the sale, once the sale opens; the
// bars never show more than what is really committed. The terms were changed on 2026-12-01: the hard cap is
// $100,000 (it was $250,000, so the same 100,000,000 $KILL are $0.001 each, were $0.0025), the token is on
// Ethereum (was Base), and the opening and TGE are no longer dated (were December 3 and 9). Whitepaper v1.1
// (chapter 15, table 15.4) still states the earlier terms until a new version is written.
export const PRESALE = {
  target: 100_000, // the hard cap: 100,000,000 $KILL at $0.001
  committed: 0,
  tokens: 100_000_000,
  price: 0.001,
  supply: 1_000_000_000,
  // When the sale opens and when TGE is, as "2026-12-03T15:00:00Z" and "2026-12-09"; empty until they are
  // announced. Set, they show again by themselves wherever a date was shown (lib/presale.ts: the home page's
  // line, the bar's status, the countdown and the calendar buttons, the card's wording); the docs (src/docs)
  // and the page's head (site/pages.ts) are written by hand and need the dates put back as well.
  opens: "",
  tge: "",
  // The sale runs on an established launch platform. When the team names it, put its name and the sale's
  // address here: the page's join button and the "where" line use them, and stay closed until then.
  platform: "",
  joinUrl: "",
  // The sale terms (limits per buyer, platform, eligibility), published before the sale opens.
  termsUrl: "",
  // What the sale takes, as its terms will say (the whitepaper names no currency): the pre-sale card offers these.
  currencies: ["USDC", "USDT"],
  // The record of commitments, as JSON (the shape is in lib/feed.ts): the pre-sale page lists them and fills
  // its bar from it. Empty until the platform is known.
  feedUrl: "",
  // where a commitment's transaction can be looked at
  explorerTx: "https://etherscan.io/tx/",
  // The token contract on Ethereum, published at TGE.
  tokenAddress: "",
};
