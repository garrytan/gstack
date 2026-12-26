**A clean push no longer stops at random when you have your own pre-push hook.** If you turned on gstack's push check and
your own hook finished without reading the list of branches, git could refuse the push with exit code 141. Now only your
hook's own answer counts. You don't have to reinstall anything: the next push that goes through replaces the old hook,
and leaves it alone if you edited it.

- The push check also refuses a password made only of letters in a commit message, when it is written like
  `DB_PASSWORD=...` or stands alone after a password's or secret's name. A word inside a sentence still only warns.
