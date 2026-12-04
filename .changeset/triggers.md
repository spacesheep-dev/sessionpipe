---
"sessionpipe": minor
"sessionpipe-core": minor
"sessionpipe-receiver": minor
---

The background service takes a receiver's notices and runs the rules they fit

- Every hello says `triggers`: on, with the topics each receiver may send notices on, or off. A hello goes at once when that changes: a rule added, paused, resumed or removed, `sessionpipe triggers on|off`, a pause the machine made, or a second pairing on a rule's receiver. Hellos go one at a time, so the last one a receiver hears is what is so now.
- Each notice of a poll answer, at most 50, is checked in the order CONTROL.md §14.7 gives: its id, the switch, its shape and times, whether it expired, whether this receiver sent it in the last 25 hours, and the first rule it fits. Its id is recorded on disk before anything runs, so a notice runs at most once, across a restart too. One that can't be recorded is not acked and runs nothing; the receiver sends it again.
- A notice sent again while its run is still getting ready (a sign-in check, say) is not acked until the run says `taken` or `ran`: the receiver never hears `duplicate` first.
- Each notice is acked at `POST {control}/notices/ack`, 50 at a time, and its ack is kept on disk until the receiver accepts it. One ack waits per notice: the final one replaces `taken`, and `duplicate` never goes out ahead of it. At most 2 000 wait for one receiver; past that the oldest that is neither `ran` nor `taken` is dropped. An ack goes back to the pairing its notice came from, even when another pairing on the same host was added meanwhile.
- `sessionpipe triggers off` holds for the next notice at once, before the file watcher notices the change.
- A run that waits is saved before its notice is told `taken`, so a crash between the two can't leave a `taken` that never gets a final ack.
- A receiver that sends notices on every answer is polled at most once a second, and this computer remembers at most 20 000 of one receiver's notice ids at a time; past that a new notice waits.
- Two pairings on one host: neither can trigger a rule, and both are told triggers are off. A second service that doesn't run the rules says off, acks nothing and writes none of their files.
- `sessionpipe-core` exports `receiverName`, the name a rule gives its receiver, so `trigger add` and the service read it the same way. An address with no host names no receiver.
- `sessionpipe-receiver` exports the notices half of a receiver as plain functions over one machine's state: `onHello`, `offer`, `forPoll` and `onAcks`, and a file to keep it in. A receiver built on them sends only topics the last hello listed, keeps one notice per subject, and never lets `duplicate` or a later final replace a `ran` it already has.
