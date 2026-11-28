# Antigravity Provider

Antigravity is a provider that gives access to Google's Antigravity API (Code Assist), supporting Gemini and Claude models through Google Cloud's infrastructure.

## Supported Models

- **Auto**: `auto` (first mid-size Gemini model, falls back to Claude when Gemini quota is reached)
- **Gemini 2.5**: `gemini-2.5-pro`, `gemini-2.5-flash`
- **Gemini 3**: `gemini-3-pro-preview`, `gemini-3-flash-preview`, `gemini-3-pro-high`, `gemini-3-pro-low`
- **Gemini 3.1–3.8**: Flash and Pro variants, including `gemini-3.1-flash-image`
- **Claude**: `claude-sonnet-4.5`, `claude-sonnet-4.6`, `claude-opus-4.5`, `claude-opus-4.6`

## Features

- ✅ Text generation with streaming
- ✅ Message history support
- ✅ System message support
- ✅ Image/media input
- ✅ Tool calls (function calling)
- ✅ Reasoning tokens (thinking budget)
- ✅ OAuth2 authentication with PKCE
- ✅ Multiple accounts with automatic switching on quota errors
- ✅ `auto` model with Gemini → Claude fallback

## Authentication

Antigravity requires OAuth2 authentication with Google. The provider supports an interactive browser-based login flow.

### CLI Login

Use the dedicated CLI tool for authentication:

```bash
# Install g4f first
pip install -e .

# Login with browser (recommended)
g4f auth antigravity login

# Login without auto-opening browser (manual URL copy)
g4f auth antigravity login --no-browser

# Login with specific project ID
g4f auth antigravity login --project-id YOUR_PROJECT_ID

# Login as a named account (repeat for each Google account)
g4f auth antigravity login --account work

# List all configured accounts
g4f auth antigravity status

# Remove one account, or all accounts
g4f auth antigravity logout work
g4f auth antigravity logout
```

### Python Login

```python
import asyncio
from g4f.Provider.needs_auth import Antigravity

# Interactive login
asyncio.run(Antigravity.login())

# Check if credentials exist
if Antigravity.has_credentials():
    print("Already logged in")
```

### Credential Storage

All of these credential sources are loaded and can be used together:

1. One file per account in `~/.antigravity/accounts/` (created by `login --account NAME`)
2. g4f config directory: `~/.config/g4f/cookies/auth_Antigravity.json`
3. Default path: `~/.antigravity/oauth_creds.json`
4. `ANTIGRAVITY_SERVICE_ACCOUNT` (a JSON object, an array of objects, or `{"accounts": [...]}`)

When a request returns a quota/rate-limit error (HTTP 429 or `RESOURCE_EXHAUSTED`),
the provider pauses that account for the affected model family (Gemini or Claude)
and retries with the next account. Accounts become eligible again after the
cooldown (default: 1 hour, configurable with `ANTIGRAVITY_QUOTA_COOLDOWN` in seconds).

## Usage Examples

### Basic Text Generation

```python
from g4f.client import Client

client = Client()

response = client.chat.completions.create(
    model="gemini-3-pro-preview",
    provider="Antigravity",
    messages=[
        {"role": "user", "content": "Explain quantum computing in simple terms"}
    ]
)

print(response.choices[0].message.content)
```

### Streaming Response

```python
from g4f.client import Client

client = Client()

stream = client.chat.completions.create(
    model="gemini-2.5-pro",
    provider="Antigravity",
    messages=[
        {"role": "user", "content": "Write a short story about AI"}
    ],
    stream=True
)

for chunk in stream:
    if chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)
```

### Automatic Model Selection

```python
from g4f.client import Client

client = Client()

response = client.chat.completions.create(
    model="auto",
    provider="Antigravity",
    messages=[
        {"role": "user", "content": "Summarize this document"}
    ]
)

print(response.choices[0].message.content)
```

`auto` uses the first available mid-size Gemini Flash model. If Gemini returns a
quota error for every configured account, the request is retried with a Claude
model instead.

### With Thinking Budget (Reasoning)

```python
from g4f.client import Client

client = Client()

response = client.chat.completions.create(
    model="gemini-3-pro-high",  # Uses high thinking level
    provider="Antigravity",
    messages=[
        {"role": "user", "content": "Solve this complex math problem: ..."}
    ]
)

print(response.choices[0].message.content)
```

### Using Claude via Antigravity

```python
from g4f.client import Client

client = Client()

response = client.chat.completions.create(
    model="claude-sonnet-4.5",
    provider="Antigravity",
    messages=[
        {"role": "user", "content": "Hello Claude!"}
    ]
)

print(response.choices[0].message.content)
```

## Environment Variables

| Variable | Description |
|----------|-------------|
| `ANTIGRAVITY_SERVICE_ACCOUNT` | JSON string with OAuth credentials, an array of credentials, or `{"accounts": [...]}` |
| `ANTIGRAVITY_ACCOUNTS_DIR` | Directory with per-account credential JSON files (default: `~/.antigravity/accounts`) |
| `ANTIGRAVITY_QUOTA_COOLDOWN` | Seconds an account is skipped after a quota error (default: `3600`) |
| `ANTIGRAVITY_PROJECT_ID` | Google Cloud project ID (auto-discovered if not set) |

## Troubleshooting

### "No credentials found" Error

Run the login command:
```bash
g4f auth antigravity login
```

### "Token expired" Error

Tokens are automatically refreshed. If refresh fails, run login again:
```bash
g4f auth antigravity logout
g4f auth antigravity login
```

### Quota / rate-limit errors

Add another Google account to keep requests running when one account runs out of
quota:
```bash
g4f auth antigravity login --account second
g4f auth antigravity status
```
With `model="auto"`, requests additionally fall back from Gemini to Claude.

### Port 51121 Already in Use

The OAuth callback server uses port 51121. If it's in use:
```bash
g4f auth antigravity login --no-browser
```
Then manually copy the redirect URL.

## Notes

- Antigravity uses Google Cloud's Code Assist API
- Access may depend on your Google Cloud account permissions
- Some models support different "thinking levels" for enhanced reasoning
