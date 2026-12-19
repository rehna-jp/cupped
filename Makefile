SHELL := /bin/bash

.PHONY: build typecheck test test:rules vectors test:program budget:devnet topup:devnet dev:web dev:bot deploy:devnet e2e

build:
	npm run build

typecheck:
	npm run typecheck

test:
	npm test

test:rules:
	npm run test:rules

vectors:
	npm run vectors

test:program:
	npm run test:program

budget:devnet:
	npm run budget:devnet

topup:devnet:
	npm run topup:devnet

dev:web:
	npm run dev:web

dev:bot:
	npm run dev:bot

deploy:devnet:
	npm run deploy:devnet

e2e:
	npm run e2e
