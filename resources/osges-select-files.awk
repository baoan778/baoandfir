{
  # Print TAB-separated "inode<TAB>path" for regular files of a TSK bodyfile.
  # Usage: awk -F"|" -v pfx="<virtual subdir>" [-v rx="<lowercase ERE>"] -f osges-select-files.awk vol.body
  # Split on the separator, never on fixed columns: inode width varies.
  # rx narrows by name/path glob (grep --glob); empty rx keeps everything.
}
BEGIN { FS = "|" }
substr($4, 1, 1) == "r" {
  if (pfx != "" && !($2 == pfx || index($2, pfx "/") == 1)) next
  if (rx != "") {
    n = split($2, seg, "/")
    base = seg[n]
    if (tolower(base) !~ rx && tolower($2) !~ rx) next
  }
  printf "%s\t%s\n", $3, $2
}
