
Lobby __io_bridge := Object clone do(
	spawn := method(name, args, done,
		coroDoLater(Lobby __io_bridge run(name, args, done))
		nil
	)
	run := method(name, args, done,
		r := nil
		e := try(
			if(Lobby hasLocalSlot(name) not, Exception raise("Unknown Lobby method: " .. name))
			if((Lobby getSlot(name) type != "Block") or(Lobby getSlot(name) isActivatable not),
				Exception raise("Unknown Lobby method: " .. name))
			r = Lobby perform(name asSymbol, args)
			// Read r with getSlot: sending a message to a method value would run it.
			// UTF-8: the bridge copies a wide (ucs2/ucs4) string's raw bytes as if they were UTF-8.
			r = utf8(if(getSlot("r") isNil, "", getSlot("r") asString))
		)
		if(e isNil, return report(done, true, r))
		// The same text a failed eval prints: the error and its Io backtrace.
		m := nil
		try(m = e coroutine backTraceString)
		if(m isNil or(m type != "Sequence") or(m isEmpty),
			if(try(m = "Exception: " .. e error asString), m = "Exception: " .. e type))
		report(done, false, m asUTF8)
	)
	// A Sequence as UTF-8; anything else as it is, so that JS can report a non-string result.
	utf8 := method(v, if(v type == "Sequence", v asUTF8, v))
	// Split text into UTF-8 pieces of at most `limit` bytes, at character boundaries,
	// so that each piece crosses the JS bridge buffer on its own.
	utf8Chunks := method(text, limit,
		t := text asUTF8
		chunks := list()
		start := 0
		while(start < t size,
			end := (start + limit) min(t size)
			while(if(end < t size, (t at(end) bitwiseAnd(192)) == 128, false), end = end - 1)
			chunks append(t exSlice(start, end))
			start = end
		)
		chunks
	)
	errorChunk := method(i, Lobby __io_call_error at(i))
	// Settle the call even when its value cannot be sent to JS, for example because it
	// does not fit the JS bridge. Falls back to a short diagnostic.
	report := method(done, ok, value,
		sent := try(done call(ok, value))
		if(sent isNil, return nil)
		note := nil
		if(try(note = if(ok,
				"Exception: Io result could not be sent to JS: " .. sent error,
				// Cut at a character boundary, so that no character is split.
				utf8Chunks(value, 1024) first .. "
... (Io error truncated: " .. value size ..
					" bytes could not be sent to JS: " .. sent error .. ")")),
			note = "Exception: Io call failed and its error could not be sent to JS")
		code := nil
		try(if(ok and(sent error asString containsSeq("overflow")), code = "ERR_IO_RESULT_TOO_LARGE"))
		if(try(done call(false, note asUTF8, code)),
			done call(false, "Exception: Io call failed and its error could not be sent to JS"))
	)
)
nil
