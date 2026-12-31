# How VisionCraft works

A guide to the whole project in plain words: what happens at each step, which file does it,
and why it was built that way. Read it top to bottom once, then open the files it names.

## The idea in one minute

Think of a **teacher, an examiner and a student**.

- The **teacher** (YOLOE) is a big model that understands words. Say "soccer ball" and it finds
  soccer balls in photos, with no training. It is clever but slow, and sometimes wrong.
- The **examiner** (the consensus engine) asks the teacher the same question in several ways and
  compares the answers. Same answer every time: trust it. Different answers: ask a person.
- The **student** (YOLO26) studies only the trusted answers. It learns one job, so it is small
  and fast enough for a phone.

Teaching a small model with a big one is called **distillation**.

## Step by step

### 1. Photos

The browser shrinks big photos, then uploads them eight at a time. The server turns each photo
upright, saves a full copy and a thumbnail, and skips exact duplicates by comparing fingerprints
(SHA-256 hashes).

- Files: `frontend/src/pages/ImagesStep.tsx`, `backend/app/routers/images.py`
- "Find free photos on the web" runs in the browser (`frontend/src/lib/webphotos.ts`), not on
  the server. Photo sites limit how much one address may ask for, and a free server shares its
  address with thousands of other apps.

### 2. Label

The teacher looks at each photo three times: as it is, mirrored, and enlarged. Each look is a
**voter**. Two more voters look at a shrunken copy, only to find things that fill most of the
photo. The teacher often misses those up close, like reading a poster with your nose against it.

> Like asking three friends to count the people in a photo. If all three say four, you believe
> it. If they say four, four and two, you look yourself.

`consensus.py` then does three things for every photo:

1. **Groups** boxes that overlap a lot: they are probably the same object.
2. **Averages** each group into one box, and gives it a confidence. The confidence is high when
   many voters found the object *and* their boxes line up.
3. **Sorts** the boxes:

| Confidence | What happens |
|---|---|
| 0.35 or more | trusted, goes to training |
| 0.12 to 0.35 | you are asked |
| below 0.12 | ignored |

Photos where nothing was found are mostly left out of training. The Train page says how many
there are and links to them, because often the object is there and was missed.

The raw votes are stored. Moving the sliders only repeats the sorting, which takes
microseconds, so no model has to run again.

- Files: `backend/app/core/teachers.py` (the looks), `backend/app/core/consensus.py` (the vote)

### 3. Check

You see the doubtful photos first. What is on screen is what gets saved: delete wrong boxes,
draw missing ones. A few random *trusted* photos are mixed in at the end as a **spot-check**.
They show how good the labels nobody looked at really are, the way a shop opens one box from
each delivery.

- Files: `frontend/src/pages/ReviewStep.tsx`, `frontend/src/components/BoxEditor.tsx`

### 4. Train

`build_dataset` in `services.py` prepares the study material. The details here decide how good
the model gets:

- **Doubtful regions are painted grey.** Labelling them could teach a mistake. Leaving them
  unlabelled would teach the student that a real object is *background*. Hiding them does
  neither, and the rest of the photo can still be used.
- **Photos with no boxes are limited to 15%.** Often the teacher simply missed the object.
- **Some photos you checked are locked away** as an exam the student never sees while studying
  (the *gold set*). Without that, the score would be like marking your own homework.
- **Photo detail** is chosen from the size of the boxes: 960 px if many objects are tiny, else 640.

`trainer.py` then fine-tunes a YOLO26 model that already knows everyday objects, which is why a
hundred photos can be enough.

- Files: `backend/app/services.py`, `backend/app/core/trainer.py`

### 5. Use

The model is exported to **ONNX**, a format that runs almost anywhere (think PDF, but for
models). The browser downloads it once and runs it on the device itself, so the camera picture
never leaves the phone.

- Files: `frontend/src/pages/DeployStep.tsx`, `frontend/src/lib/detector.ts`

## Where everything runs

```mermaid
flowchart LR
    B[Browser<br/>Vercel] <--> A[API<br/>Render]
    A <--> D[(Database and photos<br/>Supabase)]
    A --> M[Labelling and training<br/>Modal]
    M <--> D
```

- **Vercel** serves the website.
- **Render** runs the API. It is small and free, so it never does heavy work.
- **Supabase** keeps the database and the photo files.
- **Modal** rents computers by the second for labelling and training, then switches them off.

The API gives Modal temporary links to the photos instead of passwords. If a worker were ever
compromised, it could reach nothing else.

## Decisions worth explaining in an interview

**Why not just use the big model everywhere?**
It needs about a second per photo on a CPU. The student needs about 15 ms, so it can handle live
video, and it works offline.

**How do you know which automatic labels to trust?**
Agreement between different looks at the same photo, not just the model's own confidence.
A model can be sure and wrong once; being wrong in the same place on three different looks is
less likely.

**What was the hardest bug?**
Models came out useless although training "worked". Only boxes above 0.55 confidence were
trusted, but this kind of teacher is rarely that sure, even when it is right. On one test set
only 13 of 110 photos reached training. The fix came from measuring how often boxes were right
at each confidence level ([benchmarks](BENCHMARKS.md), section 3).

**How do you delete with undo?**
The item disappears at once, but the server is only told after eight seconds. Undo just cancels
the timer, so nothing has to be restored. Closing the tab sends the delete straight away
(`frontend/src/lib/undo.ts`).

**What would you do next?**
Accounts instead of private links, a GPU for training, and learning from the mistakes people
correct on the Use page.

## Words to know

| Word | Meaning |
|---|---|
| Bounding box | the rectangle around an object |
| Confidence | how sure a model is about a box, 0 to 1 |
| IoU | how much two boxes overlap: 1 is identical, 0 is apart |
| Precision | of everything it found, how much was right |
| Recall | of everything there was, how much it found |
| mAP50 | one score combining both, counting a box as right at IoU 0.5 or more |
| Epoch | one full pass over the training photos |
| Open vocabulary | can look for things described in words, without training |

## Read the code in this order

1. `backend/app/core/consensus.py`: the core idea, about 230 lines of plain numpy
2. `backend/app/services.py`: `build_dataset` and `distillation_report`
3. `backend/app/jobs.py`: how long tasks run in the background and report progress
4. `frontend/src/lib/undo.ts`: a small, complete example of the frontend style
5. `backend/tests/test_api.py`: the whole flow, with a fake teacher
