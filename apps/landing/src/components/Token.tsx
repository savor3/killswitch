// The $KILL token, as whitepaper v1.1 chapter 15 states it. Facts only, with the paper's own notice.
import type { CSSProperties } from "react";
import { PRESALE, PRESALE_URL, WHITEPAPER_URL } from "../config";
import { OPENS_DAY, TGE_DAY, whole } from "../lib/presale";
import { Presale } from "./Presale";
import { WordReveal } from "./WordReveal";

// The big line: the two dates while they are set (config.ts), "Pre-sale December 3. TGE December 9."; without
// them it says soon, and nothing that would have to be taken back.
const nb = (s: string) => s.replace(/ /g, "~");
const LINE = OPENS_DAY && TGE_DAY ? `Pre-sale ${nb(OPENS_DAY)}.\n*TGE* *${nb(TGE_DAY)}.*` : "Pre-sale soon.\n*TGE* *to* *follow.*";

export function Token() {
  return (
    <section className="token" id="token" aria-labelledby="token-h">
      <div className="token-top">
        <h2 id="token-h" className="token-label">
          The $KILL token
        </h2>
        <WordReveal as="p" className="token-big" text={LINE} start={0.95} end={0.5} />
      </div>
      <div data-rv="up">
        <Presale />
      </div>
      <div className="token-mid">
        <p className="token-label token-label-r" data-rv="fade">
          Four jobs on the guardian network
        </p>
        <WordReveal as="p" className="token-jobs" text="Guardian bonds. Review fees. Blocklist stakes. Governance." start={0.98} end={0.55} />
      </div>
      <div className="token-bottom">
        <div className="token-copy" data-rv="up">
          <p>
            $KILL is the bond and the unit of payment for a network of independent guardians. Your caps never depend on it:
            no cap, pause or kill switch needs the token.
          </p>
          <div className="token-links">
            <a className="sbtn sbtn-red" href={PRESALE_URL}>
              <span>The Pre-sale</span>
              <i aria-hidden="true">
                <b>→</b>
              </i>
            </a>
            <a className="token-link" href={WHITEPAPER_URL} target="_blank" rel="noopener">
              Read the token chapter
            </a>
          </div>
        </div>
        <dl className="token-facts">
          {[
            ["Fixed supply", whole(PRESALE.supply)],
            ["Pre-sale price", `$${PRESALE.price}`],
            ["Offered in the pre-sale", `${Math.round((PRESALE.tokens / PRESALE.supply) * 100)}%`],
            ["Network", "Ethereum"],
          ].map(([k, v], i) => (
            <div key={k} data-rv="up" style={{ "--rv-i": i + 1 } as CSSProperties}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </div>
      <p className="token-note" data-rv="fade">
        For information only, not financial advice or a promise of return. The sale is subject to its published terms and
        is not open in every country. None of the token’s jobs is live at TGE.
      </p>
      <span className="px" aria-hidden="true" />
    </section>
  );
}
