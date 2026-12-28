.DEFAULT_GOAL := check

NODE_IMAGE := node:$(shell sed 's/^v//' .nvmrc)
SHELLCHECK_IMAGE := koalaman/shellcheck:v0.12.0@sha256:58f379f5dc85dd049c9795f66706745f7cf9c8638f5149f4a5b87c0d42de4149
CHECK_MEMORY ?= 4g

# Node checks run in a tmpfs copy of the files that Git tracks or does not ignore, without Git
# metadata, with four CPUs and the host user's identity. ShellCheck reads the checkout read-only.
USER_ID := $(shell id -u)
GROUP_ID := $(shell id -g)
DOCKER_RUN := docker run --rm --cpus 4 --memory $(CHECK_MEMORY) --pids-limit 512 \
	--user $(USER_ID):$(GROUP_ID) --read-only --cap-drop ALL --security-opt no-new-privileges \
	--tmpfs /work:exec,size=3g,uid=$(USER_ID),gid=$(GROUP_ID) \
	--tmpfs /tmp:exec,size=1g,mode=1777 --env HOME=/tmp
# A tracked file deleted from the checkout only warns.
SOURCE := git ls-files -z --cached --others --exclude-standard | \
	tar --null --no-recursion --ignore-failed-read --files-from=- -cf -
# tests/container/admit refuses with exit 75 while the one-minute load is at or above twice the
# CPU count.
NODE_RUN = tests/container/admit && $(SOURCE) | \
	$(DOCKER_RUN) --interactive --workdir /work $(NODE_IMAGE) sh -ec '\
	tar -xf -; \
	sh tests/container/check $(1)'

.PHONY: check lint shellcheck test unit contract build macos pack
check: shellcheck
	$(call NODE_RUN,check)
lint: shellcheck
	$(call NODE_RUN,lint)
shellcheck:
	tests/container/admit && $(DOCKER_RUN) --network none \
		--mount type=bind,src=$(CURDIR),dst=/source,readonly --workdir /source \
		--entrypoint /bin/shellcheck $(SHELLCHECK_IMAGE) -x -P SCRIPTDIR \
		tests/container/admit tests/container/check tests/container/pack
test:
	$(call NODE_RUN,test)
# CI runs unit and contract as parallel jobs; test runs both.
unit:
	$(call NODE_RUN,unit)
contract:
	$(call NODE_RUN,contract)
build:
	$(call NODE_RUN,build)

# The checks of a disposable GitHub macOS runner, which has no containers; the last step refuses any other host.
macos:
	npm ci --ignore-scripts --no-audit --no-fund
	npm run build
	npm test
	npm run contract
	node scripts/launchd-check.ts

# The release archive of the exact commit COMMIT, in the new absolute directory OUT.
pack:
	@./tests/container/pack "$(COMMIT)" "$(OUT)"
