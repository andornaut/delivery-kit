.DEFAULT_GOAL := check

NODE_IMAGE := node:$(shell sed 's/^v//' .nvmrc)
SHELLCHECK_IMAGE := koalaman/shellcheck:v0.12.0@sha256:58f379f5dc85dd049c9795f66706745f7cf9c8638f5149f4a5b87c0d42de4149
CHECK_MEMORY ?= 4g

# The checkout is bound read-only; the Node checks run in a tmpfs copy without Git metadata,
# dependencies or build output, with four CPUs and the host user's identity.
USER_ID := $(shell id -u)
GROUP_ID := $(shell id -g)
DOCKER_RUN := docker run --rm --cpus 4 --memory $(CHECK_MEMORY) --pids-limit 512 \
	--user $(USER_ID):$(GROUP_ID) --read-only --cap-drop ALL --security-opt no-new-privileges \
	--mount type=bind,src=$(CURDIR),dst=/source,readonly \
	--tmpfs /work:exec,size=3g,uid=$(USER_ID),gid=$(GROUP_ID) \
	--tmpfs /tmp:exec,size=1g,mode=1777 --env HOME=/tmp
# tests/container/admit refuses with exit 75 while the one-minute load is at or above twice the
# CPU count.
NODE_RUN = tests/container/admit && $(DOCKER_RUN) --workdir /work $(NODE_IMAGE) sh -ec '\
	tar -C /source --exclude=./.git --exclude=node_modules --exclude=./dist \
		--exclude=./.worktrees --exclude=./.claude -cf - . | tar -xf -; \
	npm ci --ignore-scripts --no-audit --no-fund; \
	npm --prefix tests/contract ci --ignore-scripts --no-audit --no-fund; \
	$(1)'

LINT := npm run check && npm run lint
CONTRACT := npm run contract
UNIT := npm test && npm run test:cloudflare-workflow
TEST := $(CONTRACT) && $(UNIT)
BUILD := npm run build && npm run package:check

.PHONY: check lint shellcheck test unit contract build
check: shellcheck
	$(call NODE_RUN,$(LINT) && $(TEST) && npm run package:check)
lint: shellcheck
	$(call NODE_RUN,$(LINT))
shellcheck:
	tests/container/admit && $(DOCKER_RUN) --network none --workdir /source \
		--entrypoint /bin/shellcheck $(SHELLCHECK_IMAGE) -x -P SCRIPTDIR tests/container/admit
test:
	$(call NODE_RUN,$(TEST))
# CI runs unit and contract as parallel jobs; test runs both.
unit:
	$(call NODE_RUN,npm run build && $(UNIT))
contract:
	$(call NODE_RUN,$(CONTRACT))
build:
	$(call NODE_RUN,$(BUILD))
