import { useMemo, useState, type ReactNode } from 'react';
import { Calculator, ExternalLink, ShieldAlert, Sparkles } from 'lucide-react';
import {
  STAKING_BLOCK_SECONDS,
  STAKING_DEFAULT_REWARD_LDOGE,
  STAKING_MATURITY_BLOCKS,
  STAKING_MIN_AGE_HOURS,
  estimateSimpleStake,
  estimateStakeByNetwork,
  parseCoinInput,
} from '../lib/staking';
import { formatLdoge } from '../lib/litedoge';
import { openExternalUrl } from '../lib/native';
import { Notice, cx } from './ui';

const RELEASE_URL = 'https://github.com/nerdlabs-dev/LDOGE-DEV-2/releases/tag/3.6.1.10';
const RELEASE_NOTES_URL = 'https://github.com/nerdlabs-dev/LDOGE-DEV-2/blob/3.6.1.10/doc/release-notes-3.6.1.9.md';
const SITE_URL = 'https://litedoge.info/';
const ANN_URL = 'https://bitcointalk.org/index.php?topic=1308769.0';
const EXPLORER_URL = 'http://172.76.92.138:60001/';
const GITHUB_CORE_URL = 'https://github.com/ldoge/LDOGE';
const GITHUB_DEV2_URL = 'https://github.com/nerdlabs-dev/LDOGE-DEV-2';
const COINPAPRIKA_URL = 'https://coinpaprika.com/coin/ldoge-litedoge/';
const X_URL = 'https://x.com/litedogeldogeus';
const REDDIT_URL = 'https://www.reddit.com/r/litedoge/';
const TELEGRAM_URL = 'https://t.me/ldoge';
const DISCORD_URL = 'https://discord.gg/Rw9BtWnKvm';
const FACEBOOK_URL = 'https://www.facebook.com/Litedoge';
const SOLANA_CA = '6nq6NouBH2HiT7rRLrkagKM1UZ5GBGKqEQWx71QGpump';
const SOLANA_DEX_URL = `https://dexscreener.com/solana/${SOLANA_CA}`;

function fmtSat(sat: bigint): string {
  return formatLdoge(sat, { minDecimals: 2, maxDecimals: 8 });
}

function fmtWait(days: number): string {
  if (!Number.isFinite(days) || days <= 0) return '—';
  return days >= 1 ? `${days.toFixed(1)} days` : `${(days * 24).toFixed(1)} hours`;
}

function SourceLink({ url, children }: { url: string; children: ReactNode }) {
  return (
    <button type="button" className="source-link" onClick={() => openExternalUrl(url)}>
      <span className="wrap">{children}</span>
      <ExternalLink size={13} />
    </button>
  );
}

function CalcTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="calc-tile">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

export function LiteDogePage() {
  const [calcMode, setCalcMode] = useState<'simple' | 'core'>('simple');
  const [amountText, setAmountText] = useState('100000');
  const [rateText, setRateText] = useState('1');
  const [yearsText, setYearsText] = useState('1');
  const [weightText, setWeightText] = useState('');
  const [rewardText, setRewardText] = useState(String(STAKING_DEFAULT_REWARD_LDOGE));

  const amount = parseCoinInput(amountText);
  const rate = rateText.trim() === '' ? null : Number(rateText);
  const years = yearsText.trim() === '' ? null : Number(yearsText);
  const weight = parseCoinInput(weightText);
  const reward = parseCoinInput(rewardText);

  const simple = useMemo(() => {
    if (amount === null || rate === null || years === null || !Number.isFinite(rate) || !Number.isFinite(years)) return null;
    return estimateSimpleStake({ amount, yearlyRatePercent: rate, years });
  }, [amount, rate, years]);

  const core = useMemo(() => {
    if (amount === null || weight === null || reward === null) return null;
    return estimateStakeByNetwork({ amount, networkWeight: weight, rewardPerBlock: reward, blockSeconds: STAKING_BLOCK_SECONDS });
  }, [amount, weight, reward]);

  return (
    <div className="tab-page about-page">
      <div className="page-head">
        <div className="page-head-main">
          <p className="eyebrow">About the coin · such history</p>
          <h1>LiteDoge Chain</h1>
          <p>LDOGE · Much coin. Very community. Such shibe. Wow.</p>
        </div>
        <img className="page-mascot" src="./img/litedoge-coin.png" alt="" aria-hidden="true" />
      </div>

      <figure className="about-hero">
        <div className="about-hero-art">
          <img
            className="about-hero-logo"
            src="./img/litedoge-logo-classic.png"
            width={560}
            height={560}
            alt="Official LiteDoge logo: a smiling Shiba Inu coin that says no premine, wow, much staking, such fun and just speed"
          />
          <img className="about-hero-paw" src="./img/litedoge-paw.png" alt="" aria-hidden="true" />
        </div>
        <figcaption>
          <span className="about-hero-caption">Real official LiteDoge art · Since 2015 · Not financial advice</span>
        </figcaption>
      </figure>

      <div className="tag-row" aria-label="LiteDoge quick facts">
        <span className="tag tag-gold">LDOGE</span>
        <span className="tag">Since 2015</span>
        <span className="tag">Scrypt → PoS 2.0</span>
        <span className="tag">64 s blocks</span>
        <span className="tag">0.1 LDOGE fee</span>
        <span className="tag">Fair launch</span>
        <span className="tag">No premine</span>
        <span className="tag">No cap</span>
      </div>

      <section className="nfa-card" aria-label="Risk warning">
        <span className="nfa-icon"><ShieldAlert size={22} /></span>
        <div>
          <h2>This is not financial advice.</h2>
          <p>
            This page is general information about LiteDoge Chain only. It is not investment, tax or legal advice. LDOGE is a small community meme coin and its value can be zero. Staking rewards change with the network and can be zero. Do your own research, never spend more than you can lose, and keep your wallet password and recovery phrase private.
          </p>
        </div>
      </section>

      <section className="doge-card">
        <div className="doge-card-head">
          <span className="doge-card-icon"><Sparkles size={18} /></span>
          <h2>Summary · such coin</h2>
        </div>
        <blockquote className="official-quote">
          “LITEDOGE ($LDOGE) — the fast fun coin aiding in development of Scrypt Technology as a Layer 1 coin, with 10 to 30 seconds per transaction, no cap on supply.”
          <cite>Official LiteDoge website, litedogeofficial.org (archived December 2024)</cite>
        </blockquote>
        <p>
          <strong>LiteDoge (LDOGE)</strong> is a peer-to-peer cryptocurrency and a lite fork of Dogecoin. It started in March 2015 as a fair launch: no premine and no initial coin offering. Its genesis block is dated 15 March 2015 at 20:15 UTC. Mining (Scrypt proof-of-work) ran for 8,000 blocks: the last proof-of-work block was 8,000 on 19 March 2015 at 21:08:33 UTC, and the first proof-of-stake block (8,001) came at 21:10:56 UTC. It is a community-run chain with fast, low-fee payments and proof-of-stake block rewards. Its community calls it the fast, fun coin: much wow, very doge.
        </p>
      </section>

      <section className="doge-card">
        <div className="doge-card-head">
          <span className="doge-card-icon"><Calculator size={18} /></span>
          <h2>How it works · very stake</h2>
        </div>
        <figure className="about-inline-figure">
          <img
            src="./img/litedoge-proof-of-stake.png"
            width={300}
            height={290}
            loading="lazy"
            alt="Official LiteDoge proof-of-stake diagram: three blocks linked to a safe"
          />
          <figcaption>Official LiteDoge website diagram: proof of stake 2.0.</figcaption>
        </figure>
        <ul className="about-bullets">
          <li>
            <strong>From mining to staking.</strong> LiteDoge began with Scrypt proof-of-work. Mining ended at block 8,000 on 19 March 2015. From block 8,001 the chain uses Proof of Stake (PoS 2.0): people who hold coins in their own wallet can find new blocks.
          </li>
          <li>
            <strong>Fast blocks.</strong> The target block time is {STAKING_BLOCK_SECONDS} seconds and difficulty adjusts every block. The peer-to-peer port is 17014 and the RPC port is 17015.
          </li>
          <li>
            <strong>Block reward.</strong> A proof-of-stake block pays 500 LDOGE at current heights (early eras paid more; the official README lists a maximum proof-of-stake reward of 500.1 LDOGE and a 1% annual interest figure). Coins need {STAKING_MIN_AGE_HOURS} hours of age before they can stake, and staked coins mature after {STAKING_MATURITY_BLOCKS} blocks.
          </li>
          <li>
            <strong>Low fees, no cap.</strong> The standard fee is 0.1 LDOGE (it was 0.01 LDOGE before block 595,000). The coin supply has no hard cap. On 21 December 2026 the supply was about 16.42 billion LDOGE (CoinPaprika).
          </li>
          <li>
            <strong>Core wallet.</strong> LiteDoge Core (LiteDoge-Qt and the <span className="mono">litedoged</span> daemon) runs on Windows, macOS and Linux. Official builds are on GitHub in <span className="mono">ldoge/LDOGE</span> (3.6.0.1 in 2022) and <span className="mono">nerdlabs-dev/LDOGE-DEV-2</span> (3.6.1.10 in December 2026). The README to-do list names an Electrum light wallet and turning proof-of-work mining back on (up to 18 coins per proof-of-work block). This mobile wallet is a separate, self-custody app.
          </li>
        </ul>
      </section>

      <section className="doge-card">
        <div className="doge-card-head">
          <span className="doge-card-icon"><Sparkles size={18} /></span>
          <h2>History · much past</h2>
        </div>
        <ol className="timeline">
          <li>
            <span className="timeline-dot" aria-hidden="true" />
            <div>
              <strong>15–16 March 2015 · Launch</strong>
              <p>Fair launch with no premine and no ICO. The genesis block is dated 15 March 2015 (20:15 UTC); the official site gives 16 March 2015 as launch day.</p>
            </div>
          </li>
          <li>
            <span className="timeline-dot" aria-hidden="true" />
            <div>
              <strong>19 March 2015 · End of mining</strong>
              <p>The last proof-of-work block was 8,000 (21:08:33 UTC) and the first proof-of-stake block was 8,001 (21:10:56 UTC). LiteDoge has been a staking chain since then.</p>
            </div>
          </li>
          <li>
            <span className="timeline-dot" aria-hidden="true" />
            <div>
              <strong>2015 and later · Rewards and fees settle</strong>
              <p>Block rewards stepped down over time to 500 LDOGE per block. The transaction fee changed from 0.01 to 0.1 LDOGE at block 595,000.</p>
            </div>
          </li>
          <li>
            <span className="timeline-dot" aria-hidden="true" />
            <div>
              <strong>2019–2022 · Official site, mobile wallet and Core 3.6.0.1</strong>
              <p>The official site ran a shop-acceptance campaign (“LiteDoge accepted here”), the community published an official LiteDoge mobile wallet, and the <span className="mono">ldoge/LDOGE</span> repository published Core 3.6.0.1 builds for Windows, macOS and Linux.</p>
            </div>
          </li>
          <li>
            <span className="timeline-dot" aria-hidden="true" />
            <div>
              <strong>2026 · Modern Core updates (LDOGE-DEV-2)</strong>
              <p>The <span className="mono">nerdlabs-dev/LDOGE-DEV-2</span> wallet added themes, a stake report, a staking yearly interest estimate, easy peer add and removal, and faster peer search. Release 3.6.1.10 (13 December 2026) added "Try seed nodes" and "Try all known peers" plus the <span className="mono">findpeers</span> daemon command, and checkpoints up to block 5,525,000.</p>
            </div>
          </li>
          <li>
            <span className="timeline-dot timeline-dot-next" aria-hidden="true" />
            <div>
              <strong>Next · Electrum light wallet</strong>
              <p>The README to-do list names an Electrum-style light wallet and enabling proof-of-work mining again. This app stays self-custody and works with LiteDoge peers, a chain service or a read-only explorer.</p>
            </div>
          </li>
        </ol>
      </section>

      <section className="news-card" aria-label="Latest LiteDoge news">
        <div className="news-head">
          <img className="news-logo" src="./img/litedoge-core-banner.png" width={64} height={64} alt="LiteDoge Core wallet logo" loading="lazy" />
          <div className="news-head-text">
            <div className="news-badge">Latest news · 13 Dec 2026</div>
            <h2>LiteDoge 3.6.1.10 is out · such update</h2>
          </div>
        </div>
        <p>
          The modern LiteDoge Core wallet now has themes, a stake report, a staking yearly interest calculator and easy peer add or removal. The newest release makes finding peers faster: new <strong>Try seed nodes</strong> and <strong>Try all known peers</strong> buttons in the Peers tab, and <span className="mono">findpeers [seeds|all]</span> in <span className="mono">litedoged</span>. Checkpoints now reach block 5,525,000, and the wallet speaks 12 languages.
        </p>
        <div className="btn-row btn-row-wrap">
          <button type="button" className="btn btn-primary btn-sm" onClick={() => openExternalUrl(RELEASE_URL)}>
            <ExternalLink size={15} /> Open release 3.6.1.10
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => openExternalUrl(RELEASE_NOTES_URL)}>
            <ExternalLink size={15} /> 3.6.1.9 release notes
          </button>
        </div>
      </section>

      <section className="calc-card" aria-label="Staking estimate calculator">
        <div className="doge-card-head">
          <span className="doge-card-icon"><Calculator size={18} /></span>
          <h2>Staking estimate · wow</h2>
        </div>
        <p className="field-hint">
          A rough estimate of staking rewards. It is not a promise and not financial advice.
        </p>
        <div className="segmented" role="tablist" aria-label="Calculator mode">
          <button type="button" role="tab" aria-selected={calcMode === 'simple'} className={cx(calcMode === 'simple' && 'segmented-active')} onClick={() => setCalcMode('simple')}>
            Simple estimate
          </button>
          <button type="button" role="tab" aria-selected={calcMode === 'core'} className={cx(calcMode === 'core' && 'segmented-active')} onClick={() => setCalcMode('core')}>
            Core formula
          </button>
        </div>

        {calcMode === 'simple' ? (
          <>
            <div className="calc-inputs">
              <label className="field" htmlFor="calc-amount">
                <span className="field-label">Amount (LDOGE)</span>
                <input id="calc-amount" className="input" value={amountText} onChange={(event) => setAmountText(event.target.value)} placeholder="e.g. 100000" inputMode="decimal" autoComplete="off" />
              </label>
              <label className="field" htmlFor="calc-rate">
                <span className="field-label">Yearly rate (%)</span>
                <input id="calc-rate" className="input" value={rateText} onChange={(event) => setRateText(event.target.value)} placeholder="1" inputMode="decimal" autoComplete="off" />
              </label>
              <label className="field" htmlFor="calc-years">
                <span className="field-label">Years</span>
                <input id="calc-years" className="input" value={yearsText} onChange={(event) => setYearsText(event.target.value)} placeholder="1" inputMode="decimal" autoComplete="off" />
              </label>
            </div>
            {simple ? (
              <div className="calc-result">
                <span className="calc-big-label">Estimated staking rewards a year</span>
                <strong className="calc-big">+{fmtSat(simple.yearlySat)} <small>LDOGE</small></strong>
                <div className="calc-tiles">
                  <CalcTile label="Per day" value={`${fmtSat(simple.dailySat)} LDOGE`} />
                  <CalcTile label="Per month" value={`${fmtSat(simple.monthlySat)} LDOGE`} />
                  <CalcTile label="Per year" value={`${fmtSat(simple.yearlySat)} LDOGE`} />
                </div>
                <p className="calc-line">
                  At {simple.aprPercent}% a year for {years} {years === 1 ? 'year' : 'years'}: about <strong>{fmtSat(simple.endBalanceSat)} LDOGE</strong> in total (interest {fmtSat(simple.yearsInterestSat)} LDOGE). Simple estimate, no compounding.
                </p>
              </div>
            ) : (
              <Notice tone="warn">
                Enter an amount of LDOGE, a yearly rate from 0.01% to 1000%, and 1 to 100 years. LiteDoge specs list about 1% a year, but the real rate depends on the network stake weight.
              </Notice>
            )}
            <p className="field-hint">
              LiteDoge pays a fixed reward per staked block, not interest on coin age. The 1% rate is only an example from the coin specs. Use the Core formula for the block-reward math.
            </p>
          </>
        ) : (
          <>
            <div className="calc-inputs">
              <label className="field" htmlFor="calc-core-amount">
                <span className="field-label">Amount (LDOGE)</span>
                <input id="calc-core-amount" className="input" value={amountText} onChange={(event) => setAmountText(event.target.value)} placeholder="e.g. 100000" inputMode="decimal" autoComplete="off" />
              </label>
              <label className="field" htmlFor="calc-weight">
                <span className="field-label">Network stake weight (LDOGE)</span>
                <input id="calc-weight" className="input" value={weightText} onChange={(event) => setWeightText(event.target.value)} placeholder="e.g. 5000000000" inputMode="decimal" autoComplete="off" />
              </label>
              <label className="field" htmlFor="calc-reward">
                <span className="field-label">Reward per block (LDOGE)</span>
                <input id="calc-reward" className="input" value={rewardText} onChange={(event) => setRewardText(event.target.value)} placeholder="500" inputMode="decimal" autoComplete="off" />
              </label>
            </div>
            {core ? (
              <div className="calc-result">
                <span className="calc-big-label">Estimated yearly rate (APR)</span>
                <strong className="calc-big">{core.aprPercent.toFixed(2)}<small> %</small></strong>
                <div className="calc-tiles">
                  <CalcTile label="Per day" value={`${fmtSat(core.dailySat)} LDOGE`} />
                  <CalcTile label="Per month" value={`${fmtSat(core.monthlySat)} LDOGE`} />
                  <CalcTile label="Per year" value={`${fmtSat(core.yearlySat)} LDOGE`} />
                </div>
                <p className="calc-line">
                  {core.stakesPerDay >= 1
                    ? `About ${core.stakesPerDay.toFixed(1)} stakes a day.`
                    : `One stake about every ${fmtWait(core.nextStakeDays ?? 0)}.`}{' '}
                  Reward per stake: {reward} LDOGE. Block time: {STAKING_BLOCK_SECONDS} seconds.
                </p>
              </div>
            ) : (
              <Notice tone="warn">
                Enter an amount of LDOGE, the network stake weight in LDOGE (more than 0), and the reward per block (default 500). Find the network stake weight in LiteDoge Core: Help → Debug window → Console, run <span className="mono">getstakinginfo</span> and read <span className="mono">netstakeweight</span>.
              </Notice>
            )}
            <p className="field-hint">
              This is the same math as the Interest Estimate window in LiteDoge Core 3.6.x. Coins stake once they are {STAKING_MIN_AGE_HOURS} hours old; stakes come at random and the network weight moves, so this is only an average.
            </p>
          </>
        )}
        <p className="calc-nfa">Estimate only. This is not financial advice.</p>
      </section>

      <section className="doge-card sources-card" aria-label="Official LiteDoge links and data">
        <h2>Official links and live data · much info</h2>
        <p className="field-hint">
          Real LiteDoge pages and communities. Links open in your browser. Always check the address in the app before you send coins. Facts on this page come from the official site (archived December 2024), the LiteDoge Core README on GitHub, the Bitcointalk announcement thread and CoinPaprika market data checked on 21 December 2026.
        </p>
        <h3 className="source-group">Chain, code and market</h3>
        <div className="source-list">
          <SourceLink url={SITE_URL}>litedoge.info · official site (now points to the Bitcointalk announcement)</SourceLink>
          <SourceLink url={ANN_URL}>bitcointalk.org · official LiteDoge announcement thread</SourceLink>
          <SourceLink url={EXPLORER_URL}>172.76.92.138:60001 · live LiteDoge block explorer</SourceLink>
          <SourceLink url={GITHUB_CORE_URL}>github.com/ldoge/LDOGE · LiteDoge Core source and releases</SourceLink>
          <SourceLink url={GITHUB_DEV2_URL}>github.com/nerdlabs-dev/LDOGE-DEV-2 · modern Core wallet 3.6.1.10</SourceLink>
          <SourceLink url={COINPAPRIKA_URL}>coinpaprika.com/coin/ldoge-litedoge · LDOGE price and market cap</SourceLink>
        </div>
        <h3 className="source-group">Community</h3>
        <div className="source-list">
          <SourceLink url={X_URL}>x.com/litedogeldogeus · official X (Twitter)</SourceLink>
          <SourceLink url={REDDIT_URL}>reddit.com/r/litedoge · LiteDoge subreddit</SourceLink>
          <SourceLink url={TELEGRAM_URL}>t.me/ldoge · LiteDoge Telegram</SourceLink>
          <SourceLink url={DISCORD_URL}>discord.gg/Rw9BtWnKvm · LiteDoge Discord (invite from the official site)</SourceLink>
          <SourceLink url={FACEBOOK_URL}>facebook.com/Litedoge · LiteDoge Facebook</SourceLink>
        </div>
        <div className="token-note">
          <strong>Community token on Solana (not the LiteDoge L1 chain)</strong>
          <p>
            The official LiteDoge README and announcement thread also link a community LDOGE token on Solana. Its contract is <span className="mono">{SOLANA_CA}</span>. It is a separate token, not the LDOGE coin this wallet sends, and this app does not support it. Do your own research.
          </p>
          <SourceLink url={SOLANA_DEX_URL}>dexscreener.com · Solana LDOGE pair</SourceLink>
        </div>
      </section>

      <p className="privacy-line">
        <ShieldAlert size={15} /> Much info. Very wow. Not financial advice.
      </p>
    </div>
  );
}
