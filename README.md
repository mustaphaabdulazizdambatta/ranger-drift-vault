# 🐻 Ranger-Drift Delta-Neutral Basis Vault

> Hackathon submission for Ranger Build-A-Bear Hackathon — Drift Side Track

A production-ready, fully on-chain delta-neutral basis trading vault built on [Drift Protocol](https://drift.trade) and integrated with [Ranger Earn](https://ranger.finance).

## Strategy: Cash-and-Carry Delta-Neutral Basis Trade

```
Long 1 SOL (spot) + Short 1 SOL-PERP = Net Delta ≈ 0
Yield = Funding Rate (longs pay shorts) + Basis Convergence
Target APY: 15–35%
```

No directional risk. No disqualified yield sources. Fully on-chain.

---

## Quick Start

```bash
# Install dependencies
npm install

# Run tests
npm test

# Dry-run deployment (no real transactions)
npm run deploy:dry

# Run strategy in dry-run mode
npm run strategy:dry

# Deploy to mainnet (requires KEYPAIR and RPC_URL)
RPC_URL=https://your-rpc.com KEYPAIR=./keypair.json npm run deploy:mainnet
```

## Project Structure

```
├── src/
│   ├── vault/
│   │   ├── lib.rs              # Anchor program (7 instructions)
│   │   ├── state.rs            # Account definitions
│   │   ├── math.rs             # Share/fee calculations (Rust)
│   │   ├── math_ts.ts          # Share/fee calculations (TypeScript)
│   │   ├── constants.rs        # Protocol constants
│   │   ├── errors.rs           # Error codes
│   │   └── events.rs           # On-chain events
│   ├── strategy/
│   │   ├── delta_neutral.ts    # Keeper bot
│   │   ├── risk_manager.ts     # Risk engine
│   │   └── backtester.ts       # Historical simulator
│   └── adaptors/
│       └── ranger_adaptor.rs   # Ranger Earn CPI adaptor
├── tests/
│   └── vault.test.ts           # Test suite
├── scripts/
│   └── deploy.ts               # Deployment script
└── docs/
    └── STRATEGY_DOCUMENTATION.md  # Full strategy docs
```

## Key Features

- ✅ **Delta-neutral**: Spot long + perp short, delta ≈ 0
- ✅ **Drift-native**: Uses Drift spot market + SOL-PERP
- ✅ **On-chain verifiable**: All positions on Solscan
- ✅ **Ranger Earn compatible**: CPI adaptor included
- ✅ **Risk managed**: Health rate, drawdown, leverage limits
- ✅ **High-water mark**: Performance fees only on new profits
- ✅ **Emergency pause**: One-TX vault pause

## Risk Controls

| Control | Limit |
|---------|-------|
| Max leverage | 1.5x |
| Min health rate | 1.05 (warn) / 1.03 (close) |
| Max drawdown | 10% from HWM |
| Max delta drift | 2% |
| Lock period | 90 days rolling |

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `RPC_URL` | Solana RPC endpoint | mainnet-beta |
| `VAULT_KEYPAIR` | Path to keypair JSON | `./keypair.json` |
| `VAULT_PDA` | Deployed vault PDA | (from deployment.json) |
| `DRY_RUN` | Simulate only (no TX) | `true` |

## License

MIT — open-source submission for Ranger Build-A-Bear Hackathon.
