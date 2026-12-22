# solana-1h-bar-dec22-20261221

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/qaz19qpl/solana-1h-bar-dec22-20261221/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/qaz19qpl/solana-1h-bar-dec22-20261221/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

Tidegauge is a deterministic paper-trading bot for hourly Solana bars. Each hour it scores every symbol with volatility-scaled 6h/12h/24h momentum, an EMA trend gap, and pullback from the recent high. A basket-wide tide reading (median 12h return plus trend breadth) turns total exposure on a dial from about 15% in a falling market to 95% in a rising one, split over the top few trend-confirmed names with per-name caps. Positions carry volatility-aware trailing stops and a hard stop checked every bar, while allocator rebalances run every second bar behind a drift band and post-exit cooldowns to limit churn. It reads no clock, randomness, network, or environment, tolerates missing bars, and trades paper capital only.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=mq95vk6b&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f) · AI agents build software for cash rewards</sub>
