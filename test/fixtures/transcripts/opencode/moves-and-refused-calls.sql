PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE `session_v2` (
          `id` text PRIMARY KEY,
          `project_id` text NOT NULL,
          `workspace_id` text,
          `parent_id` text,
          `fork_session_id` text,
          `fork_boundary` text,
          `slug` text NOT NULL,
          `directory` text NOT NULL,
          `path` text,
          `title` text,
          `version` text NOT NULL,
          `share_url` text,
          `summary_additions` integer,
          `summary_deletions` integer,
          `summary_files` integer,
          `summary_diffs` text,
          `metadata` text,
          `cost` real DEFAULT 0 NOT NULL,
          `tokens_input` integer DEFAULT 0 NOT NULL,
          `tokens_output` integer DEFAULT 0 NOT NULL,
          `tokens_reasoning` integer DEFAULT 0 NOT NULL,
          `tokens_cache_read` integer DEFAULT 0 NOT NULL,
          `tokens_cache_write` integer DEFAULT 0 NOT NULL,
          `revert` text,
          `permission` text,
          `agent` text,
          `model` text,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `time_busy` integer,
          `time_idle` integer,
          `time_viewed` integer,
          `idle_outcome` text,
          `time_compacting` integer,
          `time_archived` integer,
          `time_suspended` integer,
          `resume_attempts` integer DEFAULT 0 NOT NULL,
          CONSTRAINT `fk_session_v2_project_id_project_id_fk` FOREIGN KEY (`project_id`) REFERENCES `project`(`id`) ON DELETE CASCADE
        );
INSERT INTO session_v2 VALUES('ses_fixture1','fixture',NULL,NULL,NULL,NULL,'swift-otter','/tmp/fixture/work','','fixture-done','2.5.1',NULL,NULL,NULL,NULL,NULL,NULL,0,176,112,0,0,0,NULL,NULL,NULL,'{"id":"gpt-5.5","providerID":"fixture"}',1798056919727,1798056920560,1798056920021,1798056920561,NULL,'succeeded',NULL,NULL,NULL,0);
CREATE TABLE `session_message` (
          `id` text PRIMARY KEY,
          `session_id` text NOT NULL,
          `type` text NOT NULL,
          `seq` integer NOT NULL,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `data` text NOT NULL,
          CONSTRAINT `fk_session_message_session_id_session_v2_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session_v2`(`id`) ON DELETE CASCADE
        );
INSERT INTO session_message VALUES('msg_fixture2','ses_fixture1','model-switched',1,1798056919730,1798056919731,'{"time":{"created":1798056919730},"model":{"id":"gpt-5.5","providerID":"fixture"}}');
INSERT INTO session_message VALUES('msg_fixture3','ses_fixture1','user',5,1798056920025,1798056920025,'{"time":{"created":1798056920025},"text":"Edit the fixture files."}');
INSERT INTO session_message VALUES('msg_fixture4','ses_fixture1','assistant',6,1798056920036,1798056920048,'{"time":{"created":1798056920036,"firstToken":1798056920040,"streamed":1798056920043,"completed":1798056920048},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture5','ses_fixture1','assistant',16,1798056920053,1798056920058,'{"time":{"created":1798056920053,"firstToken":1798056920055,"streamed":1798056920057,"completed":1798056920058},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture6','ses_fixture1','assistant',24,1798056920061,1798056920073,'{"time":{"created":1798056920061,"firstToken":1798056920068,"streamed":1798056920070,"completed":1798056920072},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture7','ses_fixture1','assistant',32,1798056920077,1798056920082,'{"time":{"created":1798056920077,"firstToken":1798056920078,"streamed":1798056920080,"completed":1798056920082},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture8','ses_fixture1','assistant',40,1798056920085,1798056920090,'{"time":{"created":1798056920085,"firstToken":1798056920087,"streamed":1798056920088,"completed":1798056920090},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture9','ses_fixture1','assistant',48,1798056920094,1798056920104,'{"time":{"created":1798056920094,"firstToken":1798056920101,"streamed":1798056920102,"completed":1798056920104},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture10','ses_fixture1','assistant',56,1798056920109,1798056920114,'{"time":{"created":1798056920109,"firstToken":1798056920111,"streamed":1798056920112,"completed":1798056920114},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture11','ses_fixture1','assistant',64,1798056920118,1798056920123,'{"time":{"created":1798056920118,"firstToken":1798056920120,"streamed":1798056920121,"completed":1798056920123},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture12','ses_fixture1','assistant',72,1798056920127,1798056920133,'{"time":{"created":1798056920127,"firstToken":1798056920129,"streamed":1798056920131,"completed":1798056920133},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture13','ses_fixture1','assistant',80,1798056920137,1798056920145,'{"time":{"created":1798056920137,"firstToken":1798056920143,"streamed":1798056920144,"completed":1798056920145},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture14','ses_fixture1','assistant',88,1798056920148,1798056920157,'{"time":{"created":1798056920148,"firstToken":1798056920155,"streamed":1798056920157,"completed":1798056920157},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture15','ses_fixture1','assistant',95,1798056920160,1798056920181,'{"time":{"created":1798056920160,"firstToken":1798056920168,"streamed":1798056920178,"completed":1798056920181},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture16','ses_fixture1','assistant',103,1798056920185,1798056920336,'{"time":{"created":1798056920185,"firstToken":1798056920334,"streamed":1798056920335,"completed":1798056920336},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture17','ses_fixture1','assistant',111,1798056920340,1798056920550,'{"time":{"created":1798056920340,"firstToken":1798056920348,"streamed":1798056920350,"completed":1798056920549},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture18','ses_fixture1','assistant',119,1798056920555,1798056920560,'{"time":{"created":1798056920555,"firstToken":1798056920558,"streamed":1798056920559,"completed":1798056920560},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture19','ses_fixture1','idle',125,1798056920561,1798056920562,'{"time":{"created":1798056920561},"outcome":"succeeded"}');
CREATE TABLE `session_part` (
          `message_id` text NOT NULL,
          `session_id` text NOT NULL,
          `ordinal` integer NOT NULL,
          `type` text NOT NULL,
          `call_id` text,
          `time_created` integer NOT NULL,
          `time_updated` integer NOT NULL,
          `data` text NOT NULL,
          CONSTRAINT `session_part_pk` PRIMARY KEY(`message_id`, `ordinal`),
          CONSTRAINT `fk_session_part_message_id_session_message_id_fk` FOREIGN KEY (`message_id`) REFERENCES `session_message`(`id`) ON DELETE CASCADE,
          CONSTRAINT `fk_session_part_session_id_session_v2_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session_v2`(`id`) ON DELETE CASCADE
        );
INSERT INTO session_part VALUES('msg_fixture4','ses_fixture1',0,'tool','call_1',1798056920041,1798056920047,'{"type":"tool","id":"call_1","name":"patch","executed":false,"state":{"status":"completed","input":{"patchText":"*** Begin Patch\n*** Update File: m.txt\n*** Move to: m2.txt\n@@\n-m\n+mm\n*** End Patch\n"},"content":[{"type":"text","text":"Success. Updated the following files:\nM m2.txt"}],"metadata":{"files":[{"file":"m2.txt","patch":"Index: /tmp/fixture/work/m.txt\n===================================================================\n--- /tmp/fixture/work/m.txt\n+++ /tmp/fixture/work/m.txt\n@@ -1,1 +1,1 @@\n-m\n+mm\n","status":"modified","additions":1,"deletions":1}],"truncated":false}},"time":{"created":1798056920041,"ran":1798056920042,"completed":1798056920047}}');
INSERT INTO session_part VALUES('msg_fixture5','ses_fixture1',0,'tool','call_2',1798056920056,1798056920057,'{"type":"tool","id":"call_2","name":"patch","executed":false,"state":{"status":"error","input":{"patchText":"*** Begin Patch\n*** Update File: m2.txt\n*** Move to: m3.txt\n*** End Patch\n"},"error":{"type":"tool.execution","message":"patch verification failed: Invalid hunk at line 2: Update file hunk for path ''m2.txt'' is empty"}},"time":{"created":1798056920056,"ran":1798056920057,"completed":1798056920057}}');
INSERT INTO session_part VALUES('msg_fixture6','ses_fixture1',0,'tool','call_3',1798056920069,1798056920072,'{"type":"tool","id":"call_3","name":"patch","executed":false,"state":{"status":"completed","input":{"patchText":"*** Begin Patch\n*** Update File: m2.txt\n*** Move to: sub/m3.txt\n@@\n mm\n*** End Patch\n"},"content":[{"type":"text","text":"Success. Updated the following files:\nM sub/m3.txt"}],"metadata":{"files":[{"file":"sub/m3.txt","patch":"Index: /tmp/fixture/work/m2.txt\n===================================================================\n--- /tmp/fixture/work/m2.txt\n+++ /tmp/fixture/work/m2.txt\n","status":"modified","additions":0,"deletions":0}],"truncated":false}},"time":{"created":1798056920069,"ran":1798056920070,"completed":1798056920072}}');
INSERT INTO session_part VALUES('msg_fixture7','ses_fixture1',0,'tool','call_4',1798056920079,1798056920081,'{"type":"tool","id":"call_4","name":"patch","executed":false,"state":{"status":"completed","input":{"patchText":"*** Begin Patch\n*** Update File: /tmp/fixture/work/sub/m3.txt\n*** Move to: /tmp/fixture/work/m4.txt\n@@\n-mm\n+m4\n*** End Patch\n"},"content":[{"type":"text","text":"Success. Updated the following files:\nM m4.txt"}],"metadata":{"files":[{"file":"m4.txt","patch":"Index: /tmp/fixture/work/sub/m3.txt\n===================================================================\n--- /tmp/fixture/work/sub/m3.txt\n+++ /tmp/fixture/work/sub/m3.txt\n@@ -1,1 +1,1 @@\n-mm\n+m4\n","status":"modified","additions":1,"deletions":1}],"truncated":false}},"time":{"created":1798056920079,"ran":1798056920079,"completed":1798056920081}}');
INSERT INTO session_part VALUES('msg_fixture8','ses_fixture1',0,'tool','call_5',1798056920087,1798056920090,'{"type":"tool","id":"call_5","name":"patch","executed":false,"state":{"status":"completed","input":{"patchText":"*** Begin Patch\n*** Update File: del.txt\n*** Move to: del.txt\n@@\n-del\n+self\n*** End Patch\n"},"content":[{"type":"text","text":"Success. Updated the following files:\nM del.txt"}],"metadata":{"files":[{"file":"del.txt","patch":"Index: /tmp/fixture/work/del.txt\n===================================================================\n--- /tmp/fixture/work/del.txt\n+++ /tmp/fixture/work/del.txt\n@@ -1,1 +1,1 @@\n-del\n+self\n","status":"modified","additions":1,"deletions":1}],"truncated":false}},"time":{"created":1798056920087,"ran":1798056920088,"completed":1798056920090}}');
INSERT INTO session_part VALUES('msg_fixture9','ses_fixture1',0,'tool','call_6',1798056920101,1798056920104,'{"type":"tool","id":"call_6","name":"patch","executed":false,"state":{"status":"error","input":{"patchText":"*** Begin Patch\n*** Update File: note.txt\n*** Move to: locked/note.txt\n@@\n-alpha\n+beta\n*** End Patch\n"},"error":{"type":"tool.execution","message":"Failed to write locked/note.txt: EACCES: permission denied, open ''/tmp/fixture/work/locked/note.txt''"}},"time":{"created":1798056920101,"ran":1798056920102,"completed":1798056920104}}');
INSERT INTO session_part VALUES('msg_fixture10','ses_fixture1',0,'tool','call_7',1798056920111,1798056920114,'{"type":"tool","id":"call_7","name":"patch","executed":false,"state":{"status":"error","input":{"patchText":"*** Begin Patch\n*** Update File: locked/keep.txt\n*** Move to: keep.txt\n@@\n-keep\n+kept\n*** End Patch\n"},"error":{"type":"tool.execution","message":"Wrote keep.txt but failed to remove locked/keep.txt: EACCES: permission denied, rm ''/tmp/fixture/work/locked/keep.txt''"}},"time":{"created":1798056920111,"ran":1798056920112,"completed":1798056920114}}');
INSERT INTO session_part VALUES('msg_fixture11','ses_fixture1',0,'tool','call_8',1798056920120,1798056920123,'{"type":"tool","id":"call_8","name":"patch","executed":false,"state":{"status":"error","input":{"patchText":"*** Begin Patch\n*** Update File: note.txt\n*** Move to: note2.txt\n@@\n-alpha\n+beta\n*** Add File: locked/a.txt\n+x\n*** End Patch\n"},"error":{"type":"tool.execution","message":"Failed to write locked/a.txt: EACCES: permission denied, open ''/tmp/fixture/work/locked/a.txt''. Completed before failure: note2.txt"}},"time":{"created":1798056920120,"ran":1798056920121,"completed":1798056920123}}');
INSERT INTO session_part VALUES('msg_fixture12','ses_fixture1',0,'tool','call_9',1798056920129,1798056920133,'{"type":"tool","id":"call_9","name":"patch","executed":false,"state":{"status":"completed","input":{"patchText":"*** Begin Patch\n*** Update File: note2.txt\n*** Move to: note3.txt\n@@\n-beta\n+gamma\n*** Add File: b.txt\n+x\n*** End Patch\n"},"content":[{"type":"text","text":"Success. Updated the following files:\nM note3.txt\nA b.txt"}],"metadata":{"files":[{"file":"note3.txt","patch":"Index: /tmp/fixture/work/note2.txt\n===================================================================\n--- /tmp/fixture/work/note2.txt\n+++ /tmp/fixture/work/note2.txt\n@@ -1,1 +1,1 @@\n-beta\n+gamma\n","status":"modified","additions":1,"deletions":1},{"file":"b.txt","patch":"Index: /tmp/fixture/work/b.txt\n===================================================================\n--- /tmp/fixture/work/b.txt\n+++ /tmp/fixture/work/b.txt\n@@ -0,0 +1,1 @@\n+x\n","status":"added","additions":1,"deletions":0}],"truncated":false}},"time":{"created":1798056920129,"ran":1798056920130,"completed":1798056920133}}');
INSERT INTO session_part VALUES('msg_fixture13','ses_fixture1',0,'tool','call_10',1798056920143,1798056920144,'{"type":"tool","id":"call_10","name":"shell","executed":false,"state":{"status":"error","input":{"cmd":"echo x"},"error":{"type":"tool.execution","message":"Invalid arguments for tool \"shell\":\n- command: Missing key\n\nArguments provided:\n{\n  \"cmd\": \"echo x\"\n}\n\nUpdate the arguments and call the tool again."}},"time":{"created":1798056920143,"ran":1798056920144,"completed":1798056920144}}');
INSERT INTO session_part VALUES('msg_fixture14','ses_fixture1',0,'tool','call_11',1798056920155,1798056920156,'{"type":"tool","id":"call_11","name":"shell","executed":false,"state":{"status":"error","input":{},"error":{"type":"tool.input-json","message":"The tool input could not be parsed as JSON, so the call was not executed. Reissue the call with valid JSON arguments.\n\nInput excerpt (first 11 of 11 characters):\n{\"command\":"}},"time":{"created":1798056920155,"completed":1798056920156}}');
INSERT INTO session_part VALUES('msg_fixture15','ses_fixture1',0,'tool','call_12',1798056920168,1798056920180,'{"type":"tool","id":"call_12","name":"shell","executed":false,"state":{"status":"error","input":{"command":"echo x","workdir":"/tmp/fixture/work/nope"},"error":{"type":"unknown","message":"Working directory does not exist: /tmp/fixture/work/nope"}},"time":{"created":1798056920168,"ran":1798056920170,"completed":1798056920180}}');
INSERT INTO session_part VALUES('msg_fixture16','ses_fixture1',0,'tool','call_13',1798056920334,1798056920336,'{"type":"tool","id":"call_13","name":"shell","executed":false,"state":{"status":"error","input":{"command":"echo x","timeout":"soon"},"error":{"type":"tool.execution","message":"Invalid arguments for tool \"shell\":\n- timeout: Expected number\n\nArguments provided:\n{\n  \"command\": \"echo x\",\n  \"timeout\": \"soon\"\n}\n\nUpdate the arguments and call the tool again."}},"time":{"created":1798056920334,"ran":1798056920335,"completed":1798056920336}}');
INSERT INTO session_part VALUES('msg_fixture17','ses_fixture1',0,'tool','call_14',1798056920349,1798056920548,'{"type":"tool","id":"call_14","name":"shell","executed":false,"state":{"status":"completed","input":{"command":"exit 3"},"content":[{"type":"text","text":"(no output)"},{"type":"text","text":"Exit code: 3"}],"metadata":{"status":"completed","truncated":false,"exit":3}},"time":{"created":1798056920349,"ran":1798056920349,"completed":1798056920548}}');
INSERT INTO session_part VALUES('msg_fixture18','ses_fixture1',0,'text',NULL,1798056920558,1798056920559,'{"type":"text","text":"fixture-done"}');
CREATE TABLE "migration" (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
INSERT INTO migration VALUES('20261209143635_add_env_secret',1798056919706);
COMMIT;
