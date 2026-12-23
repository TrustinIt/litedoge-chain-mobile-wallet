/**
 * LiteDoge staking estimate helpers.
 *
 * The "Core formula" mirrors the Interest Estimate window of LiteDoge Core
 * (nerdlabs-dev/LDOGE-DEV-2, src/qt/calcdialog.cpp): LiteDoge pays a fixed
 * reward per proof-of-stake block, not interest on coin age. What an amount
 * earns is its share of the network stake weight, times the blocks found per
 * day, times the reward per block. It is only an average: stakes come at random
 * and the network weight changes.
 *
 * The "simple" estimate uses a yearly rate the user enters. LiteDoge specs list
 * about 1% a year, but the real rate depends on the network weight.
 *
 * Nothing here is financial advice.
 */

export const STAKING_BLOCK_SECONDS = 64;
export const STAKING_DEFAULT_REWARD_LDOGE = 500;
export const STAKING_MIN_AGE_HOURS = 8;
export const STAKING_MATURITY_BLOCKS = 501;
export const SECONDS_PER_DAY = 86_400;
export const DAYS_PER_YEAR = 365.2425;
export const DAYS_PER_MONTH = 30.44;
export const MAX_AMOUNT_LDOGE = 1_000_000_000_000;

const SATS = 100_000_000;

function toSat(coins: number): bigint {
  if (!Number.isFinite(coins) || coins <= 0) return 0n;
  return BigInt(Math.round(coins * SATS));
}

/** Read a positive coin amount typed by the user. Returns null for empty or invalid text. */
export function parseCoinInput(text: string): number | null {
  const cleaned = text.trim().replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export interface SimpleStakeInput {
  /** Amount held, in LDOGE. */
  amount: number;
  /** Yearly rate in percent, for example 1 for 1%. */
  yearlyRatePercent: number;
  /** Years to keep the coins. */
  years: number;
}

export interface SimpleStakeResult {
  aprPercent: number;
  dailySat: bigint;
  monthlySat: bigint;
  yearlySat: bigint;
  yearsInterestSat: bigint;
  endBalanceSat: bigint;
}

export function estimateSimpleStake(input: SimpleStakeInput): SimpleStakeResult | null {
  const { amount, yearlyRatePercent, years } = input;
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT_LDOGE) return null;
  if (!Number.isFinite(yearlyRatePercent) || yearlyRatePercent <= 0 || yearlyRatePercent > 1000) return null;
  if (!Number.isFinite(years) || years <= 0 || years > 100) return null;
  const daily = (amount * (yearlyRatePercent / 100)) / DAYS_PER_YEAR;
  const monthly = daily * DAYS_PER_MONTH;
  const yearly = daily * DAYS_PER_YEAR;
  const interest = yearly * years;
  return {
    aprPercent: yearlyRatePercent,
    dailySat: toSat(daily),
    monthlySat: toSat(monthly),
    yearlySat: toSat(yearly),
    yearsInterestSat: toSat(interest),
    endBalanceSat: toSat(amount + interest),
  };
}

export interface NetworkStakeInput {
  /** Amount held, in LDOGE. */
  amount: number;
  /** Network stake weight, in LDOGE (getstakinginfo netstakeweight in LiteDoge Core). */
  networkWeight: number;
  /** Reward for each proof-of-stake block, in LDOGE. Current chain: 500. */
  rewardPerBlock: number;
  /** Target block time in seconds. Default: 64. */
  blockSeconds?: number;
}

export interface NetworkStakeResult {
  aprPercent: number;
  dailySat: bigint;
  monthlySat: bigint;
  yearlySat: bigint;
  stakesPerDay: number;
  /** Average days between stakes. Null when there is no chance to stake. */
  nextStakeDays: number | null;
}

export function estimateStakeByNetwork(input: NetworkStakeInput): NetworkStakeResult | null {
  const blockSeconds = input.blockSeconds ?? STAKING_BLOCK_SECONDS;
  const { amount, networkWeight, rewardPerBlock } = input;
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_AMOUNT_LDOGE) return null;
  if (!Number.isFinite(networkWeight) || networkWeight <= 0 || networkWeight > MAX_AMOUNT_LDOGE) return null;
  if (!Number.isFinite(rewardPerBlock) || rewardPerBlock <= 0 || rewardPerBlock > 1_000_000_000) return null;
  if (!Number.isFinite(blockSeconds) || blockSeconds <= 0) return null;
  const blocksPerDay = SECONDS_PER_DAY / blockSeconds;
  // A new amount joins the network weight, so it is added to the weight it shares with.
  const share = amount / (networkWeight + amount);
  const stakesPerDay = blocksPerDay * share;
  const daily = stakesPerDay * rewardPerBlock;
  const monthly = daily * DAYS_PER_MONTH;
  const yearly = daily * DAYS_PER_YEAR;
  const aprPercent = (yearly / amount) * 100;
  return {
    aprPercent,
    dailySat: toSat(daily),
    monthlySat: toSat(monthly),
    yearlySat: toSat(yearly),
    stakesPerDay,
    nextStakeDays: stakesPerDay > 0 ? 1 / stakesPerDay : null,
  };
}
