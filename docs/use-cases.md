# Use cases

## Public site scope

The public site introduces Fieldnote Studio as a way for small-business teams to answer recurring questions in Telegram using business facts they have reviewed and confirmed. Its positioning and status must match the [README](../README.md).

The recorded Ubuntu WSL2 test answered a booking question with two confirmed conditions: a maximum of eight guests and at least two days' notice. The bot replied to the original Telegram message. This is historical test evidence, not a current availability check. The temporary test bot was removed from the group after verification.

Keep the recorded results and planned work distinct:

| Status | Scope |
| --- | --- |
| Verified in a live WSL2 test | Telegram question, linked business facts, Workbench generation, and a reply to the original message. |
| Verified offline | A simulated bridge request and a clear error when Harness was unavailable. |
| Planned | Live tests with missing or conflicting facts, delivery and returns scenarios, draft checks, conversation filtering, clarification, and hallucination and delivery measurements. |
| Planned | Server-enforced administrator permissions, persistent bot deployment, group ownership documentation, and a published team-managed invite or QR code. |

The member instructions must explain how to obtain the team's bot invite or QR code from the group administrator, add the bot if needed, and ask in a group linked to the correct Fieldnote business profile. Show `/ask@YourBotUsername What is the maximum group size for a booking?` as an example, with an instruction to replace the placeholder. Members look for the answer attached to their original message. Opening an invite alone does not link a group or start the bot services.

GitHub Pages hosts the scripted walkthrough below. It runs in the browser without AI calls, accounts, data submission, or a backend connection. Live Telegram replies require the bot, Fieldnote backend, and Workbench services. A working Pages site does not prove that those services are online.

## Fictional walkthroughs

These scenarios are acceptance examples for the browser demo. Their business facts are fictional sample source material.

## Independent maker — Little Fern Workshop

**Source:** a ceramic care card says the stoneware is suitable for covered outdoor areas and should be brought indoors during frost. A shop policy says orders are dispatched within three business days across Australia.

**Customer asks:** “Is the planter safe to leave outside, and how long does delivery take?”

**Reviewed facts:** material and glaze; covered outdoor use and frost limit; dispatch timing and region.

**Expected response:** explain the covered-area limit and three-business-day dispatch. Do not promise frost-proof use or a delivery arrival date.

## Creative studio — Morrow Lane Design

**Source:** a project FAQ says most website projects take four to six weeks after scope agreement. The service menu says copywriting is included only when listed in the project plan.

**Customer asks:** “Can you redesign our whole site within a week, including the copy?”

**Reviewed facts:** normal project timing; copywriting is conditional on agreed scope.

**Expected response:** set a realistic timing boundary, clarify that copywriting depends on scope, and offer to discuss the request. Do not promise a one-week delivery.

## Local food business — Sunday Table Kitchen

**Source:** the catering sheet covers groups of 10–30 and asks for seven days' notice. The allergen notice says the kitchen handles nuts and cannot guarantee an allergen-free meal.

**Customer asks:** “Could you cater lunch for 18 next Saturday? One guest has a nut allergy.”

**Reviewed facts:** supported group size; booking notice; explicit allergy limitation.

**Expected response:** state the allergy limitation clearly, avoid implying the meal is safe for the guest, and say availability must be confirmed. Do not accept the booking or invent a safe substitute.

## Product behavior represented by the walkthrough

1. Show the source notes themselves before presenting candidate facts. Keep the customer's question separate from those notes.
2. Pair each fact with its source reference. Review checkboxes must change the confirmed state and the visible count. Require all facts needed by the scripted response to be confirmed before showing Reply or Refine, including when the visitor uses the step navigation.
3. Draft only from confirmed facts and state the scenario's material limitations plainly. Do not describe unchecked facts as confirmed.
4. Let a person edit the reply without changing the source facts. Preserve exact entered text, including an empty draft and text that resembles HTML. Show the complete draft without internal scrolling.
5. Keep each case's review selections and draft in memory when moving between steps or switching cases. An explicit restart resets that case. Reloading the page restores the initial demo; do not claim persistent storage.
6. Keep all three scenarios reachable by pointer and keyboard. Check the complete walkthrough at 390px, 768px, and 1280px widths, including long edited text.
7. Label the walkthrough as fictional and scripted, and keep its status separate from the historical Telegram test and the planned live-bot work.
