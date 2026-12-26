**A clean push no longer stops at random when you have your own pre-push hook.** If you turned on gstack's push check and
your own hook finished without reading the list of branches, git could refuse the push with exit code 141. Now only your
hook's own answer counts. You don't have to reinstall anything: the next push that goes through replaces the old hook,
keeps it as `pre-push.earlier`, and leaves it alone if you edited it.

- The push check also refuses a password in a commit message when it is written like `DB_PASSWORD=...` anywhere on a line,
  or stands alone after a password's or secret's name, also when it is made only of letters. A word inside a sentence
  still only warns.
