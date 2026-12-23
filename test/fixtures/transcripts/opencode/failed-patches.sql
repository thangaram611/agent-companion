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
INSERT INTO session_v2 VALUES('ses_fixture1','fixture',NULL,NULL,NULL,NULL,'misty-wolf','/tmp/fixture/work','','fixture-done','2.5.1',NULL,NULL,NULL,NULL,NULL,NULL,0,121,77,0,0,0,NULL,NULL,NULL,'{"id":"gpt-5.5","providerID":"fixture"}',1798056395195,1798056395917,1798056395760,1798056395918,NULL,'succeeded',NULL,NULL,NULL,0);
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
INSERT INTO session_message VALUES('msg_fixture2','ses_fixture1','model-switched',1,1798056395197,1798056395198,'{"time":{"created":1798056395197},"model":{"id":"gpt-5.5","providerID":"fixture"}}');
INSERT INTO session_message VALUES('msg_fixture3','ses_fixture1','user',5,1798056395764,1798056395764,'{"time":{"created":1798056395764},"text":"Edit the fixture files."}');
INSERT INTO session_message VALUES('msg_fixture4','ses_fixture1','assistant',6,1798056395771,1798056395789,'{"time":{"created":1798056395771,"firstToken":1798056395783,"streamed":1798056395787,"completed":1798056395789},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture5','ses_fixture1','assistant',16,1798056395795,1798056395802,'{"time":{"created":1798056395795,"firstToken":1798056395798,"streamed":1798056395800,"completed":1798056395802},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture6','ses_fixture1','assistant',24,1798056395808,1798056395822,'{"time":{"created":1798056395808,"firstToken":1798056395818,"streamed":1798056395821,"completed":1798056395822},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture7','ses_fixture1','assistant',32,1798056395828,1798056395841,'{"time":{"created":1798056395828,"firstToken":1798056395836,"streamed":1798056395839,"completed":1798056395841},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture8','ses_fixture1','assistant',40,1798056395847,1798056395857,'{"time":{"created":1798056395847,"firstToken":1798056395850,"streamed":1798056395854,"completed":1798056395857},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture9','ses_fixture1','assistant',48,1798056395862,1798056395871,'{"time":{"created":1798056395862,"firstToken":1798056395865,"streamed":1798056395868,"completed":1798056395871},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture10','ses_fixture1','assistant',56,1798056395875,1798056395882,'{"time":{"created":1798056395875,"firstToken":1798056395877,"streamed":1798056395879,"completed":1798056395882},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture11','ses_fixture1','assistant',64,1798056395887,1798056395894,'{"time":{"created":1798056395887,"firstToken":1798056395890,"streamed":1798056395892,"completed":1798056395894},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture12','ses_fixture1','assistant',72,1798056395900,1798056395907,'{"time":{"created":1798056395900,"firstToken":1798056395903,"streamed":1798056395905,"completed":1798056395907},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture13','ses_fixture1','assistant',80,1798056395912,1798056395917,'{"time":{"created":1798056395912,"firstToken":1798056395915,"streamed":1798056395916,"completed":1798056395917},"agent":"build","model":{"id":"gpt-5.5","providerID":"fixture","variant":"default"},"content":[],"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture14','ses_fixture1','idle',86,1798056395918,1798056395919,'{"time":{"created":1798056395918},"outcome":"succeeded"}');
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
INSERT INTO session_part VALUES('msg_fixture4','ses_fixture1',0,'tool','call_1',1798056395784,1798056395788,'{"type":"tool","id":"call_1","name":"patch","executed":false,"state":{"status":"error","input":{"patch":"*** Begin Patch\n*** Add File: new.txt\n+x\n*** End Patch\n"},"error":{"type":"tool.execution","message":"Invalid arguments for tool \"patch\":\n- patchText: Missing key\n\nArguments provided:\n{\n  \"patch\": \"*** Begin Patch\\n*** Add File: new.txt\\n+x\\n*** End Patch\\n\"\n}\n\nUpdate the arguments and call the tool again."}},"time":{"created":1798056395784,"ran":1798056395786,"completed":1798056395788}}');
INSERT INTO session_part VALUES('msg_fixture5','ses_fixture1',0,'tool','call_2',1798056395798,1798056395801,'{"type":"tool","id":"call_2","name":"patch","executed":false,"state":{"status":"error","input":{"patchText":"*** Begin Patch\n*** Update File: note.txt\n@@\n-missing text\n+beta\n*** End Patch\n"},"error":{"type":"tool.execution","message":"patch verification failed: Failed to find expected lines in note.txt:\nmissing text"}},"time":{"created":1798056395798,"ran":1798056395799,"completed":1798056395801}}');
INSERT INTO session_part VALUES('msg_fixture6','ses_fixture1',0,'tool','call_3',1798056395819,1798056395822,'{"type":"tool","id":"call_3","name":"patch","executed":false,"state":{"status":"error","input":{"patchText":"*** Begin Patch\n*** Update File: absent.txt\n@@\n-a\n+b\n*** End Patch\n"},"error":{"type":"tool.execution","message":"patch verification failed: Failed to read file to update /tmp/fixture/work/absent.txt: file does not exist"}},"time":{"created":1798056395819,"ran":1798056395820,"completed":1798056395822}}');
INSERT INTO session_part VALUES('msg_fixture7','ses_fixture1',0,'tool','call_4',1798056395837,1798056395840,'{"type":"tool","id":"call_4","name":"patch","executed":false,"state":{"status":"error","input":{"patchText":"*** Begin Patch\n*** Add File: locked/x.txt\n+x\n*** End Patch\n"},"error":{"type":"tool.execution","message":"Failed to write locked/x.txt: EACCES: permission denied, open ''/tmp/fixture/work/locked/x.txt''"}},"time":{"created":1798056395837,"ran":1798056395838,"completed":1798056395840}}');
INSERT INTO session_part VALUES('msg_fixture8','ses_fixture1',0,'tool','call_5',1798056395851,1798056395856,'{"type":"tool","id":"call_5","name":"patch","executed":false,"state":{"status":"error","input":{"patchText":"*** Begin Patch\n*** Update File: note.txt\n@@\n-alpha\n+beta\n*** Add File: before.txt\n+x\n*** Add File: locked/y.txt\n+x\n*** Add File: after.txt\n+x\n*** End Patch\n"},"error":{"type":"tool.execution","message":"Failed to write locked/y.txt: EACCES: permission denied, open ''/tmp/fixture/work/locked/y.txt''. Completed before failure: note.txt, before.txt"}},"time":{"created":1798056395851,"ran":1798056395853,"completed":1798056395856}}');
INSERT INTO session_part VALUES('msg_fixture9','ses_fixture1',0,'tool','call_6',1798056395865,1798056395870,'{"type":"tool","id":"call_6","name":"patch","executed":false,"state":{"status":"error","input":{"patchText":"*** Begin Patch\n*** Add File: first.txt\n+x\n*** Update File: locked/keep.txt\n*** Move to: keep.txt\n@@\n-keep\n+kept\n*** End Patch\n"},"error":{"type":"tool.execution","message":"Wrote keep.txt but failed to remove locked/keep.txt: EACCES: permission denied, rm ''/tmp/fixture/work/locked/keep.txt''. Completed before failure: first.txt"}},"time":{"created":1798056395865,"ran":1798056395867,"completed":1798056395870}}');
INSERT INTO session_part VALUES('msg_fixture10','ses_fixture1',0,'tool','call_7',1798056395878,1798056395881,'{"type":"tool","id":"call_7","name":"patch","executed":false,"state":{"status":"completed","input":{"patchText":"*** Begin Patch\n*** Update File: note.txt\n@@\n-beta\n+gamma\n*** End Patch\n"},"content":[{"type":"text","text":"Success. Updated the following files:\nM note.txt"}],"metadata":{"files":[{"file":"note.txt","patch":"Index: /tmp/fixture/work/note.txt\n===================================================================\n--- /tmp/fixture/work/note.txt\n+++ /tmp/fixture/work/note.txt\n@@ -1,1 +1,1 @@\n-beta\n+gamma\n","status":"modified","additions":1,"deletions":1}],"truncated":false}},"time":{"created":1798056395878,"ran":1798056395879,"completed":1798056395881}}');
INSERT INTO session_part VALUES('msg_fixture11','ses_fixture1',0,'tool','call_8',1798056395890,1798056395893,'{"type":"tool","id":"call_8","name":"patch","executed":false,"state":{"status":"completed","input":{"patchText":"*** Begin Patch\n*** Add File: new.txt\n+x\n*** End Patch\n"},"content":[{"type":"text","text":"Success. Updated the following files:\nA new.txt"}],"metadata":{"files":[{"file":"new.txt","patch":"Index: /tmp/fixture/work/new.txt\n===================================================================\n--- /tmp/fixture/work/new.txt\n+++ /tmp/fixture/work/new.txt\n@@ -0,0 +1,1 @@\n+x\n","status":"added","additions":1,"deletions":0}],"truncated":false}},"time":{"created":1798056395890,"ran":1798056395892,"completed":1798056395893}}');
INSERT INTO session_part VALUES('msg_fixture12','ses_fixture1',0,'tool','call_9',1798056395903,1798056395906,'{"type":"tool","id":"call_9","name":"patch","executed":false,"state":{"status":"completed","input":{"patchText":"*** Begin Patch\n*** Delete File: del.txt\n*** End Patch\n"},"content":[{"type":"text","text":"Success. Updated the following files:\nD del.txt"}],"metadata":{"files":[{"file":"del.txt","patch":"Index: /tmp/fixture/work/del.txt\n===================================================================\n--- /tmp/fixture/work/del.txt\n+++ /tmp/fixture/work/del.txt\n@@ -1,1 +0,0 @@\n-del\n","status":"deleted","additions":0,"deletions":1}],"truncated":false}},"time":{"created":1798056395903,"ran":1798056395904,"completed":1798056395906}}');
INSERT INTO session_part VALUES('msg_fixture13','ses_fixture1',0,'text',NULL,1798056395915,1798056395916,'{"type":"text","text":"fixture-done"}');
CREATE TABLE "migration" (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
INSERT INTO migration VALUES('20261209143635_add_env_secret',1798056395168);
COMMIT;
