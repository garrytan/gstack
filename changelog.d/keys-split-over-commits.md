**The push check now reads a changed file whole, at every commit you push.** Some keys are only recognized by a line near
them: an AWS secret by its name, a private key by its first line. They now stop the push when the two lines come from
different commits. A key on an old line nobody touched doesn't stop anyone.

A password inside one-line JSON, such as a nested `"password"` field, is caught like the same field on its own
line, and so is an AWS secret that starts or ends with `/` or `+`.
