import { describe, expect, it } from 'vitest';
import { estimateSimpleStake, estimateStakeByNetwork, parseCoinInput, STAKING_BLOCK_SECONDS } from '../src/lib/staking';

describe('staking estimate helpers', () => {
  it('reads positive coin amounts and rejects bad text', () => {
    expect(parseCoinInput('100,000.5')).toBe(100000.5);
    expect(parseCoinInput(' 75 ')).toBe(75);
    expect(parseCoinInput('')).toBeNull();
    expect(parseCoinInput('0')).toBeNull();
    expect(parseCoinInput('-5')).toBeNull();
    expect(parseCoinInput('1e5')).toBeNull();
    expect(parseCoinInput('abc')).toBeNull();
  });

  it('estimates simple yearly interest in exact satoshis', () => {
    const result = estimateSimpleStake({ amount: 1000, yearlyRatePercent: 10, years: 2 });
    expect(result).not.toBeNull();
    expect(result!.aprPercent).toBe(10);
    // 10% of 1000 LDOGE is 100 LDOGE a year.
    expect(result!.yearlySat).toBe(10_000_000_000n);
    expect(result!.yearsInterestSat).toBe(20_000_000_000n);
    expect(result!.endBalanceSat).toBe(120_000_000_000n);
    expect(Number(result!.monthlySat)).toBeCloseTo((10_000_000_000 * 30.44) / 365.2425, -2);
    expect(Number(result!.dailySat)).toBeCloseTo(10_000_000_000 / 365.2425, -1);
    expect(estimateSimpleStake({ amount: 0, yearlyRatePercent: 1, years: 1 })).toBeNull();
    expect(estimateSimpleStake({ amount: 100, yearlyRatePercent: 0, years: 1 })).toBeNull();
    expect(estimateSimpleStake({ amount: 100, yearlyRatePercent: 1, years: 0 })).toBeNull();
    expect(estimateSimpleStake({ amount: 100, yearlyRatePercent: 1, years: 500 })).toBeNull();
  });

  it('uses the LiteDoge Core block reward formula', () => {
    // 1000 LDOGE against 999000 LDOGE network weight is a share of 1/1000.
    // 1350 blocks a day x 0.001 x 1 LDOGE reward = 1.35 LDOGE a day.
    expect(STAKING_BLOCK_SECONDS).toBe(64);
    const result = estimateStakeByNetwork({ amount: 1000, networkWeight: 999000, rewardPerBlock: 1 });
    expect(result).not.toBeNull();
    expect(result!.stakesPerDay).toBeCloseTo(1.35, 10);
    expect(result!.dailySat).toBe(135_000_000n);
    expect(result!.monthlySat).toBe(4_109_400_000n);
    expect(result!.yearlySat).toBe(49_307_737_500n);
    expect(result!.aprPercent).toBeCloseTo(49.3077375, 6);
    expect(result!.nextStakeDays).toBeCloseTo(1 / 1.35, 10);

    // Current chain reward: 500 LDOGE per block. A new amount joins the network weight.
    const live = estimateStakeByNetwork({ amount: 1_000_000, networkWeight: 5_000_000_000, rewardPerBlock: 500 });
    expect(live).not.toBeNull();
    expect(live!.aprPercent).toBeCloseTo(((86_400 / 64) * (1_000_000 / 5_001_000_000) * 500 * 365.2425 / 1_000_000) * 100, 6);
    expect(live!.stakesPerDay).toBeCloseTo((86_400 / 64) * (1_000_000 / 5_001_000_000), 10);

    expect(estimateStakeByNetwork({ amount: 0, networkWeight: 1000, rewardPerBlock: 500 })).toBeNull();
    expect(estimateStakeByNetwork({ amount: 10, networkWeight: 0, rewardPerBlock: 500 })).toBeNull();
    expect(estimateStakeByNetwork({ amount: 10, networkWeight: 1000, rewardPerBlock: 0 })).toBeNull();
  });
});
