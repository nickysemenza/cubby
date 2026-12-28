# Import a wardrobe from photos

Photograph one person's clothes, upload them into a photo inventory Run, let an
agent propose one group per garment, then approve the groups. Approval creates
or reuses the Products and receives Inventory owned by that person. Nothing is
written to Products or Inventory before you approve.

A Run holds up to 500 photos, and the app's photo picker stops a selection
there. Split a larger wardrobe into one Run per capture session, which also
keeps each Run to one owner and a short list of locations.

## Before you start

- **Connect an agent.** Claude Code uses Cubby's claude.ai connector; Codex
  uses Cubby's ChatGPT connector. Sign in once through each connector; both use
  OAuth, so never paste a token. Run the agent from a checkout of the Cubby
  repository so it can load the
  [photo inventory skill](../../.agents/skills/photo-inventory-import/SKILL.md).
- **Create the Locations** the clothes live in (for example "Closet", "Dresser
  — top drawer"). Inventory needs a real Location to receive into.
- **Keep an Apple device available** for cutouts: a Mac running Cubby, or an
  iPhone with Cubby in the foreground, with **Automatic work on this device**
  on in Settings. Cutouts are optional; the import works without them.

## 1. Take the photos

- One person's clothes per session. A Run belongs to exactly one owner.
- Normal phone photos work, in any order, with no camera mode or per-item tap.
- Tip: shooting front, back, then size and care tags for one garment before the
  next makes grouping easier and review shorter.
- Exact model, size, fabric and care come from a readable tag or a proven
  catalog match. Without one, the value stays empty.
- Extra angles are fine; they attach to the same garment. Two identical
  garments in the same size and color become one Product with quantity 2.
- A pair of shoes is one item. Skip videos; they are not imported.
- Note the time whenever you move to another closet or drawer.

## 2. Upload and write the notes

In the iOS or macOS app, open **Photos**, select the photos, choose **Add to…**
then **Add to import run…**.

- **Owner**: whose clothes these are. It defaults to you; importing your own
  wardrobe needs no change.
- **Add a note**: write where the clothes were, by time window, plus anything
  the agent should know. For example: "9:15–9:40 Closet; 9:40–10:00 Dresser —
  top drawer. The three gray tees are the same shirt."
- **Import N photos** uploads them.

The note can only be written here, when the Run is created. If you forget it,
give the same locations to the agent in step 3.

To add more photos later, choose the same Run under **Open runs** instead of
**New run**. The Run keeps every photo in the order it was taken, so a later
batch slots in correctly.

Keep the app open until it shows **Photos uploaded**: the device reads tag text
from each photo while it uploads.

## What the Run does by itself

After upload the Run stays open through processing and review. Product and
Inventory writes still require your approval.

- **On your device, during upload**: text recognition reads tags and labels.
- **In Cubby**: each photo gets a written description when image work is on.
  A completed Apple description for the same source also clears the grouping
  prerequisite. Apple description jobs wait for a capable participating device.
  Image identification also proposes existing Products for supported single-object photos;
  open an image to see unconfirmed suggestions or why it abstained. No match
  changes a Product, attachment, or inventory without confirmation.
- **On a connected Apple device**: each garment photo gets a background-removed
  cutout, when a device is available. Tag photos are never cut out.

Cubby starts hosted grouping once all batches are sealed and every pending
photo has a description. Existing member proposals stay available while Cubby
groups newly added photos. A Run set to Claude or Codex waits for your handoff.

## 3. Have an agent propose groups

Either:

- **Your own Claude Code or Codex session.** Ask: "Use the
  photo-inventory-import skill on RUN-4K7M." The run code is on the run page.
- **Cubby's hosted agent.** Choose Cubby as the Run's grouping processor.
  If the Run asks you to connect the Cubby agent, grouping starts automatically
  once it can use that connection.

The agent groups photos by what they show, using capture order as a hint, checks each garment against existing
Products (including ones from past orders), and proposes one group per garment:
a name such as `Brand Model — Color, Size`, legible structured fields (`brandId`,
`model`, `color`, `size`, `sizeSystem`, `fit`, `materialComposition`, `careInstructions`) and verified
barcodes, editable notes with visible features and the tag text copied verbatim, the owner, and a Location from your note. Unclear sizes or other
identity details are called out in the proposal for you to resolve during review.
Where the owner or location is unclear it leaves inventory out and says why. A tag it cannot place with
confidence is held as its own unresolved group. Check held tags yourself: the
hosted agent does not reliably connect a tag to a garment photographed much
earlier. Then it stops.

## 4. Review and approve

Open the Run's page on your phone or desktop. The Shelf view lists **Needs attention** first,
then **Ready to approve**. For each proposed group you can move, split or merge
photos, switch a photo between item, packaging and label, pick a different existing
Product, or fix the name. Approve groups one at a time or as a batch, or
discard them. The Run completes when every photo is approved or discarded.

Each attached photo has one of three purposes:

- **Item** (`item`): the product itself, including retail packaging that is how
  the product is normally seen (such as a food box, a bottle, or a sealed kit).
- **Packaging** (`packaging`): a dust bag, garment bag, closed shoebox, or
  shipping box that hides the item. Packaging photos stay in the gallery, sort
  after every item photo, and become the cover only when no item photo exists
  (unless you pin one as cover). Their descriptions never drive product
  classification or identity evidence.
- **Label** (`label`): size tags, care labels, and barcode close-ups. Labels
  stay as evidence and never become covers.

Choose **Receive** to record stock at the selected Location for the Run's owner
or another selected person. If the Product is already stocked, say whether this
item is already counted, was moved, or is another copy. Only another copy adds
stock. A move is staged for the whole existing entry and happens when you
approve.
Evidence-only approval adds Product and photo evidence without changing stock.

The first choice in each group is its outcome: **Create this Product** or
**Attach to this Product**. Existing-Product comparisons are secondary and load
only when requested. Exact identifiers and color/size evidence are shown as
words, not a percentage: the heuristic rank is not a calibrated probability.
Observed identity remains separate from the chosen catalog destination.
An unresolved identity concern blocks approval until the member explicitly
resolves it; changing a Product draft does not resolve a concern. Resolution
records the original concern, member, time and optional reply, but writes no
Product or Inventory. Approval itself supplies confirmation atomically with the
Product, photo attachments and stock writes: no separate draft edit or prior
confirmation receipt is required. This also applies to legacy proposals without
a review object, whose review intent the approval path reconstructs.

The low-level direct-commit API is different: Product/Inventory writes require
explicit review intent and no unresolved concern; only skip-only groups may omit
review. Agents propose groups and stop for human approval. These boundaries are
owned by `assertPhotoGroupReviewIntent` / `commitPhotoGroup` in
`apps/web/src/domains/photo-import/server/repo/run/writer.ts` and
`resolvePhotoGroupConcern` / `approveRow` in the adjacent `proposals.ts`;
`photo-import/operations/photo-import.server.ts` exposes their public operations.
Replaying a committed approval returns its receipt without creating another
Product or Inventory entry.

**Create Product** saves the displayed draft and attaches its photos. Approval
saves verified label barcodes with either Product choice. A barcode owned by
another Product requires a new identity choice before approval.
**Attach photos** appends photos while preserving Product fields, gallery order,
and cover. Open **Product changes** to update specific name,
category, Brand reference, model, notes, or tags in the same transaction; the
review shows the old and proposed values. Review optional field changes on web;
the native client blocks applying hidden field edits. Packaging photos stay in
the gallery after item photos; labels stay labels and never become covers. **Combine photo groups…** moves photos without changing their purposes;
the destination group's Product and stock decision survive. Product duplicate
reconciliation remains a separate reviewed operation in the
[product identity journey](product-identity-journey.md).

Existing-Product duplicate candidates for a photo group are computed when the
member opens that group in the review; **Refresh** under
**Choose a different Product** recomputes them on demand.
While a Run is open, Cubby also pre-binds an unapproved group to an existing
Product when its observed identity _proves_ that Product: a shared verified
barcode, an exact variant identifier, or the same Brand with the same model,
color and size. A later order that creates such a Product converges open
groups the same way. Pre-binding never replaces a member-edited group, a
rejected candidate (**Not this one**) or a member's own choice, and a
pre-bound group whose proof stops holding returns to **Create**. Moving off a
pre-bound Product or clicking **Not this one** records a photo-lineage veto
that becomes a durable **distinct** Decision on approval (even across regrouping
or later Product merges), so duplicate convergence keeps them separate. Grouping
photos and the stock decision still wait for member approval.

Choose a stock decision: catalog evidence, already counted, and historical or
sold all attach without changing Inventory. **Receive newly counted stock**
requires a real location, positive whole-number quantity and owner; create a
count or explicitly choose a compatible existing entry to add to. Historical
intent does not record a sale. Applying a group creates no Purchase or Expense.
**Create a fresh count here** replaces an existing-entry choice, including a
rejected selection, while keeping the chosen location, quantity and owner.

Select resolved groups to apply a batch. Applying waits for saved edits and
checks each saved revision. Failed groups remain selected for retry, and applied
results stay in place. **Next unresolved item** is an explicit navigation action.
Retries recover committed receipts instead of repeating stock or field changes.

## 5. Afterwards

- **Link orders.** Import the matching store orders with the purchase import
  workflow without receiving Inventory for garments already photographed.
  Photos and orders converge in either arrival order: an order line binds to
  a photographed Product, and a photographed Product merges with an ordered
  one, only on a verified barcode, an exact variant identifier, or the exact
  same Brand + model + color + size. A likelier but unproven pair opens one
  quiet **Needs you** card (**Same, merge them** or **Different products**);
  a member's answer is final. Photos never create purchases or prices on
  their own.

See [One product, however its evidence arrives](product-identity-journey.md)
for how photos, orders and research converge on one Product.
