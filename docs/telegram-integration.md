# Telegram Integration with Fieldnote Studio

Send `/ask@BotUsername your question` in a private test group. The Python bot forwards the question to Fieldnote running on the same computer. Fieldnote reads the linked business's latest confirmed facts and generates a reply through its configured Agentaus gateway. The bot replies to the original Telegram message. Group replies do not appear in the website's draft history.

## Run locally

In Fieldnote, create or select a business profile whose facts can be shared with the test group. Confirm at least one fact.

- **Business ID**. While signed in, open the browser developer tools, go to the **Network** tab, and find the response to `/api/business/list`. The selected business has an `id` such as `b1`.
- **Telegram group ID**. Stop the test bot's polling process and send a fresh `/ask@BotUsername` message in the test group. Use the Telegram Bot API's `getUpdates` method to find the negative group ID in `message.chat.id`. Handle credentials locally.

From the repository root, open PowerShell 7.2 or later and configure the gateway and the Telegram bridge.

```powershell
$env:AGENTAUS_BASE_URL = '<your verified Agentaus gateway base URL>'
$env:AGENTAUS_API_KEY = Read-Host 'Agentaus API Key' -MaskInput
$env:FIELDNOTE_TELEGRAM_CHAT_ID = '<negative test group ID>'
$env:FIELDNOTE_TELEGRAM_BUSINESS_ID = '<Fieldnote business ID>'
$env:FIELDNOTE_TELEGRAM_BRIDGE_TOKEN = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$env:TELEGRAM_BOT_TOKEN = Read-Host 'Telegram Bot Token' -MaskInput
$server = Start-Process -FilePath (Get-Command node).Source -ArgumentList 'app/server.js' -WindowStyle Hidden -PassThru
python .\telegram-agentaus\bot.py --fieldnote
```

The website runs on local port 4327 by default. Set `FIELDNOTE_DATA_DIR` to a separate directory for testing to keep the demo data isolated. To stop the bot, press Ctrl+C. In the same window, run `Stop-Process -Id $server.Id` to stop the website process started above.

## Verify the integration

1. In Fieldnote, confirm a fictional business fact, such as a maximum group booking size of eight people.
2. In the linked Telegram group, send `/ask@BotUsername Write a two-sentence customer reply in Chinese explaining the maximum group booking size.` Check that the bot replies to the original message and says the limit is eight people.
3. In Fieldnote, change the limit to ten people and confirm the updated fact. Send the same request again and check that the reply now says ten.
4. Ask about a price that has yet to be confirmed. Check that the bot says it lacks that information. Send a regular message in the linked group and mention the bot in a different group. Check that neither message receives a reply.

Use a dedicated test group for this project. Linking a group makes the selected business profile's confirmed facts available for replies in that group. To run the original mode that calls Agentaus directly, start the bot without `--fieldnote`.
