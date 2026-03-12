# ============================================================
#  Ranger-Drift Delta-Neutral Vault — Makefile
#  Usage: make <target>
#  Run `make help` to see all available commands
# ============================================================

.DEFAULT_GOAL := help
.PHONY: help install install-rust install-solana install-anchor install-node \
        build test backtest \
        deploy-dry deploy \
        start start-live monitor \
        clean reset

# ── Colours ──────────────────────────────────────────────────
BOLD  := \033[1m
GREEN := \033[32m
CYAN  := \033[36m
RESET := \033[0m

# ── Config (override via env or .env file) ───────────────────
-include .env

RPC_URL       ?= https://api.mainnet-beta.solana.com
KEYPAIR       ?= ./keypair.json
VAULT_PDA     ?= $(shell cat deployment.json 2>/dev/null | grep -o '"vaultPda": *"[^"]*"' | cut -d'"' -f4)
DRY_RUN       ?= true
NODE          := node
TSX           := npx ts-node

# ── Help ─────────────────────────────────────────────────────
help:
	@echo ""
	@echo "$(BOLD)Ranger-Drift Delta-Neutral Vault$(RESET)"
	@echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
	@echo ""
	@echo "$(CYAN)SETUP$(RESET)"
	@echo "  make install          Full install (Rust + Solana + Anchor + Node)"
	@echo "  make install-rust     Install Rust toolchain only"
	@echo "  make install-solana   Install Solana CLI only"
	@echo "  make install-anchor   Install Anchor CLI only"
	@echo "  make install-node     Install Node dependencies only"
	@echo "  make wallet           Generate a new keypair"
	@echo ""
	@echo "$(CYAN)BUILD & TEST$(RESET)"
	@echo "  make build            Compile Anchor program"
	@echo "  make test             Run full test suite"
	@echo "  make backtest         Run historical strategy simulation"
	@echo ""
	@echo "$(CYAN)DEPLOY$(RESET)"
	@echo "  make deploy-dry       Simulate deployment (no transactions)"
	@echo "  make deploy           Deploy to mainnet (requires funded keypair)"
	@echo ""
	@echo "$(CYAN)RUN$(RESET)"
	@echo "  make start            Start keeper bot in DRY_RUN mode"
	@echo "  make start-live       Start keeper bot in LIVE mode (real trades)"
	@echo "  make monitor          Tail live metrics from keeper logs"
	@echo ""
	@echo "$(CYAN)UTIL$(RESET)"
	@echo "  make clean            Remove build artefacts"
	@echo "  make reset            Clean + remove node_modules"
	@echo "  make status           Show wallet balance + vault state"
	@echo ""
	@echo "$(CYAN)ENV VARS$(RESET)"
	@echo "  RPC_URL=$(RPC_URL)"
	@echo "  KEYPAIR=$(KEYPAIR)"
	@echo "  VAULT_PDA=$(VAULT_PDA)"
	@echo "  DRY_RUN=$(DRY_RUN)"
	@echo ""

# ── Full Install ─────────────────────────────────────────────
install: install-rust install-solana install-anchor install-node
	@echo ""
	@echo "$(GREEN)$(BOLD)✅ All dependencies installed.$(RESET)"
	@echo "   Next: make wallet && make build && make test"

# ── Rust ─────────────────────────────────────────────────────
install-rust:
	@echo "$(BOLD)→ Installing Rust...$(RESET)"
	@if command -v rustc >/dev/null 2>&1; then \
		echo "  Rust already installed: $$(rustc --version)"; \
	else \
		curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable; \
		. "$$HOME/.cargo/env"; \
	fi
	@rustup target add bpfel-unknown-none 2>/dev/null || true
	@echo "$(GREEN)  ✓ Rust ready$(RESET)"

# ── Solana CLI ───────────────────────────────────────────────
install-solana:
	@echo "$(BOLD)→ Installing Solana CLI...$(RESET)"
	@if command -v solana >/dev/null 2>&1; then \
		echo "  Solana already installed: $$(solana --version)"; \
	else \
		sh -c "$$(curl -sSfL https://release.solana.com/v1.18.0/install)"; \
		export PATH="$$HOME/.local/share/solana/install/active_release/bin:$$PATH"; \
	fi
	@echo "$(GREEN)  ✓ Solana CLI ready$(RESET)"

# ── Anchor ───────────────────────────────────────────────────
install-anchor:
	@echo "$(BOLD)→ Installing Anchor...$(RESET)"
	@if command -v anchor >/dev/null 2>&1; then \
		echo "  Anchor already installed: $$(anchor --version)"; \
	else \
		cargo install --git https://github.com/coral-xyz/anchor avm --locked --force; \
		avm install latest; \
		avm use latest; \
	fi
	@echo "$(GREEN)  ✓ Anchor ready$(RESET)"

# ── Node dependencies ────────────────────────────────────────
install-node:
	@echo "$(BOLD)→ Installing Node dependencies...$(RESET)"
	@if ! command -v node >/dev/null 2>&1; then \
		echo "  Node.js not found. Install Node >= 18 from https://nodejs.org"; \
		exit 1; \
	fi
	@node --version | grep -qE 'v(1[89]|[2-9][0-9])' || \
		(echo "  Node >= 18 required. Got: $$(node --version)" && exit 1)
	@npm install
	@echo "$(GREEN)  ✓ Node deps installed$(RESET)"

# ── Wallet ───────────────────────────────────────────────────
wallet:
	@if [ -f "$(KEYPAIR)" ]; then \
		echo "$(BOLD)Keypair already exists at $(KEYPAIR)$(RESET)"; \
		echo "  Address: $$(solana address -k $(KEYPAIR))"; \
	else \
		echo "$(BOLD)→ Generating new keypair at $(KEYPAIR)...$(RESET)"; \
		solana-keygen new --outfile $(KEYPAIR) --no-bip39-passphrase; \
		echo "$(GREEN)  ✓ Keypair created$(RESET)"; \
	fi
	@echo ""
	@echo "  Fund this address with SOL before deploying:"
	@solana address -k $(KEYPAIR) 2>/dev/null || echo "  (keypair not yet created)"

# ── Sync program IDs ─────────────────────────────────────────────
sync-ids:
	@echo "$(BOLD)→ Syncing program IDs...$(RESET)"
	@mkdir -p target/deploy
	@[ -f target/deploy/ranger_drift_vault-keypair.json ] || \
		solana-keygen new --outfile target/deploy/ranger_drift_vault-keypair.json --no-bip39-passphrase --silent
	@[ -f target/deploy/ranger_adaptor-keypair.json ] || \
		solana-keygen new --outfile target/deploy/ranger_adaptor-keypair.json --no-bip39-passphrase --silent
	@VAULT_ID=$$(solana-keygen pubkey target/deploy/ranger_drift_vault-keypair.json); \
	 ADPT_ID=$$(solana-keygen pubkey  target/deploy/ranger_adaptor-keypair.json); \
	 echo "  Vault:   $$VAULT_ID"; \
	 echo "  Adaptor: $$ADPT_ID"; \
	 sed -i.bak "s|declare_id!(\".*\")|declare_id!(\"$$VAULT_ID\")|" src/vault/lib.rs && rm -f src/vault/lib.rs.bak; \
	 sed -i.bak "s|ranger_drift_vault = \".*\"|ranger_drift_vault = \"$$VAULT_ID\"|g" Anchor.toml && rm -f Anchor.toml.bak; \
	 sed -i.bak "s|ranger_adaptor = \".*\"|ranger_adaptor = \"$$ADPT_ID\"|g" Anchor.toml && rm -f Anchor.toml.bak
	@echo "$(GREEN)  ✓ IDs synced$(RESET)"

# ── Build ────────────────────────────────────────────
build: sync-ids
	@echo "$(BOLD)→ Building Anchor program...$(RESET)"
	anchor build
	@echo "$(GREEN)  ✓ Build complete$(RESET)"

# ── Test ─────────────────────────────────────────────────────
test:
	@echo "$(BOLD)→ Running test suite...$(RESET)"
	npm test
	@echo "$(GREEN)  ✓ Tests passed$(RESET)"

# ── Backtest ─────────────────────────────────────────────────
backtest:
	@echo "$(BOLD)→ Running strategy backtest (425 days)...$(RESET)"
	npm run backtest

# ── Deploy dry-run ───────────────────────────────────────────
deploy-dry:
	@echo "$(BOLD)→ Simulating deployment (DRY RUN — no transactions)...$(RESET)"
	DRY_RUN=true \
	RPC_URL=$(RPC_URL) \
	KEYPAIR=$(KEYPAIR) \
	npm run deploy:dry
	@echo ""
	@echo "$(GREEN)  ✓ Dry run complete. Check deployment.json for addresses.$(RESET)"

# ── Deploy live ──────────────────────────────────────────────
deploy:
	@echo "$(BOLD)→ Deploying to mainnet...$(RESET)"
	@[ -f "$(KEYPAIR)" ] || (echo "No keypair at $(KEYPAIR). Run: make wallet" && exit 1)
	@echo "  Wallet: $$(solana address -k $(KEYPAIR))"
	@echo "  Balance: $$(solana balance -k $(KEYPAIR) --url $(RPC_URL) 2>/dev/null || echo 'unknown')"
	@echo ""
	@read -p "  Confirm mainnet deploy? [y/N] " ans && [ "$$ans" = "y" ] || exit 0
	DRY_RUN=false \
	RPC_URL=$(RPC_URL) \
	VAULT_KEYPAIR=$(KEYPAIR) \
	npm run deploy:mainnet
	@echo ""
	@echo "$(GREEN)  ✓ Deployed. Vault address saved to deployment.json$(RESET)"
	@cat deployment.json 2>/dev/null | grep '"vaultPda"' || true

# ── Start keeper (dry) ───────────────────────────────────────
start:
	@echo "$(BOLD)→ Starting keeper bot in DRY RUN mode...$(RESET)"
	@echo "  Vault PDA: $(VAULT_PDA)"
	@echo "  (No trades will be executed)"
	@echo ""
	DRY_RUN=true \
	RPC_URL=$(RPC_URL) \
	VAULT_KEYPAIR=$(KEYPAIR) \
	VAULT_PDA=$(VAULT_PDA) \
	npm run strategy:start

# ── Start keeper (live) ──────────────────────────────────────
start-live:
	@echo "$(BOLD)$(GREEN)→ Starting keeper bot in LIVE mode...$(RESET)"
	@[ -n "$(VAULT_PDA)" ] || (echo "VAULT_PDA not set. Run make deploy first or set in .env" && exit 1)
	@echo "  Vault PDA: $(VAULT_PDA)"
	@echo "  Wallet:    $$(solana address -k $(KEYPAIR))"
	@echo ""
	@read -p "  ⚠️  This will execute REAL trades. Continue? [y/N] " ans && [ "$$ans" = "y" ] || exit 0
	DRY_RUN=false \
	RPC_URL=$(RPC_URL) \
	VAULT_KEYPAIR=$(KEYPAIR) \
	VAULT_PDA=$(VAULT_PDA) \
	npm run strategy:start

# ── Monitor ──────────────────────────────────────────────────
monitor:
	@echo "$(BOLD)→ Monitoring live metrics (Ctrl+C to stop)...$(RESET)"
	@mkdir -p logs
	@while true; do \
		clear; \
		echo "$(BOLD)Ranger-Drift Vault — Live Monitor$(RESET)  ($$(date))"; \
		echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"; \
		if [ -f logs/metrics.json ]; then \
			cat logs/metrics.json | $(NODE) -e "\
				const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')); \
				console.log('  SOL Price:       \$$'+d.solPrice.toFixed(2)); \
				console.log('  Spot SOL:        '+d.spotSolBalance.toFixed(4)+' SOL'); \
				console.log('  Perp Short:      '+d.perpShortSizeBase.toFixed(4)+' SOL'); \
				console.log('  Delta:           '+d.delta.toFixed(6)+' SOL'); \
				console.log('  Delta (bps):     '+d.deltaAbsBps.toFixed(0)+' bps'); \
				console.log('  Funding (ann):   '+(d.fundingRateAnnualizedPct).toFixed(2)+'%'); \
				console.log('  Health Rate:     '+d.healthRate.toFixed(3)); \
				console.log('  Unrealized PnL:  \$$'+d.unrealizedPnl.toFixed(2)); \
				console.log('  NAV:             \$$'+d.navUsdc.toFixed(2)); \
				console.log('  Updated:         '+new Date(d.timestamp).toISOString()); \
			" 2>/dev/null || cat logs/metrics.json; \
		else \
			echo "  Waiting for keeper bot to write metrics..."; \
			echo "  Run: make start"; \
		fi; \
		echo ""; \
		echo "  Log entries: $$(wc -l < logs/snapshots.jsonl 2>/dev/null || echo 0)"; \
		sleep 10; \
	done

# ── Status ───────────────────────────────────────────────────
status:
	@echo "$(BOLD)→ Vault Status$(RESET)"
	@echo ""
	@echo "  Wallet:  $$(solana address -k $(KEYPAIR) 2>/dev/null || echo 'no keypair')"
	@echo "  Balance: $$(solana balance -k $(KEYPAIR) --url $(RPC_URL) 2>/dev/null || echo 'unknown')"
	@echo "  Vault:   $(VAULT_PDA)"
	@if [ -f deployment.json ]; then \
		echo ""; \
		echo "  deployment.json:"; \
		cat deployment.json; \
	fi

# ── Clean ────────────────────────────────────────────────────
clean:
	@echo "$(BOLD)→ Cleaning build artefacts...$(RESET)"
	rm -rf target/ dist/ .anchor/
	@echo "$(GREEN)  ✓ Cleaned$(RESET)"

reset: clean
	@echo "$(BOLD)→ Removing node_modules...$(RESET)"
	rm -rf node_modules/
	@echo "$(GREEN)  ✓ Reset complete. Run: make install$(RESET)"
