default:
    @just --list

# Install dependencies from the lockfile.
install:
    npm ci

# Run the Worker locally.
dev:
    npm run dev

# Build the Worker.
build:
    npm run build

# Check TypeScript.
check:
    npm run check

# Build the Worker and run integration tests.
test:
    npm test

# Run the type check and integration tests.
verify: check test

# Sign in to Cloudflare for deployments.
cf-login:
    npm exec cf -- auth login

# Verify and deploy the Worker to Cloudflare.
deploy: verify
    npm run deploy

# Set and verify the configured Access app's 30-day session and 100-year OAuth grant.
setup-access:
    npm run setup:access

# Configure Access sessions and print ChatGPT setup instructions. Passing a URL checks discovery only.
setup-chatgpt endpoint="":
    npm run setup:chatgpt {{ if endpoint == "" { "" } else { "-- " + quote(endpoint) } }}

# Test the installed plugin through Codex using a public map point.
test-codex:
    codex exec --ephemeral --skip-git-repo-check --sandbox read-only "Call only Location Helper's reverse_geocode MCP tool once with latitude 40.7484 and longitude -73.9857. Report the address and attribution from the tool. If it is unavailable, report that."
