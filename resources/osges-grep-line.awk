{
  # "line:content" -> "path<TAB>line<TAB>content"; -v pth="<virtual path>"
  i = index($0, ":")
  if (i == 0) next
  printf "%s\t%s\t%s\n", pth, substr($0, 1, i - 1), substr($0, i + 1)
}
