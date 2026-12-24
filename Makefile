# SFTP Sync build and development tasks.
#
# Run `make` or `make help` for the available targets. Every target is a thin
# shell around npm, so `npm run …` keeps working for anyone who prefers it.

SHELL := /usr/bin/env bash
.SHELLFLAGS := -eu -o pipefail -c
.DEFAULT_GOAL := help

VERSION := $(shell node -p "require('./package.json').version")
VSIX    := dist/sftp-sync-$(VERSION).vsix

.PHONY: help
help: ## Show this help
	@grep -hE '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}'

## --- build ---------------------------------------------------------------

.PHONY: deps
deps: ## Install the dependencies from package-lock.json
	npm ci

.PHONY: build
build: ## Compile TypeScript into out/
	npm run compile

.PHONY: watch
watch: ## Recompile on every change (F5 in VS Code starts the extension host)
	npm run watch

# vsce runs `vscode:prepublish`, which compiles, so this needs no build first.
.PHONY: package
package: ## Build the .vsix into dist/
	@mkdir -p dist
	npx vsce package --out $(VSIX)
	@echo "built $(VSIX)"

.PHONY: clean
clean: ## Remove build artefacts
	rm -rf out dist *.vsix

## --- verify --------------------------------------------------------------

.PHONY: check
check: lint test package ## Run every check CI runs

.PHONY: lint
lint: ## Type-check without writing output
	npx tsc -p ./ --noEmit

.PHONY: test
test: ## Run the unit tests
	npm test

# Only what ships: a finding in a build tool never reaches anybody's editor,
# and failing on those would teach people to ignore this check.
.PHONY: vuln
vuln: ## Check runtime dependencies for known vulnerabilities
	npm audit --omit=dev --audit-level=moderate
