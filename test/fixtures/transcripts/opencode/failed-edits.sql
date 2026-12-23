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
INSERT INTO session_v2 VALUES('ses_fixture1','fixture',NULL,NULL,NULL,NULL,'neon-rocket','/tmp/fixture/work','','fixture-done','2.5.1',NULL,NULL,NULL,NULL,NULL,NULL,0,99,63,0,0,0,NULL,NULL,NULL,'{"id":"fixture","providerID":"fixture"}',1798056392904,1798056393599,1798056393396,1798056393601,NULL,'succeeded',NULL,NULL,NULL,0);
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
INSERT INTO session_message VALUES('msg_fixture2','ses_fixture1','model-switched',1,1798056392908,1798056392909,'{"time":{"created":1798056392908},"model":{"id":"fixture","providerID":"fixture"}}');
INSERT INTO session_message VALUES('msg_fixture3','ses_fixture1','user',5,1798056393400,1798056393400,'{"time":{"created":1798056393400},"text":"Edit the fixture files."}');
INSERT INTO session_message VALUES('msg_fixture4','ses_fixture1','assistant',6,1798056393407,1798056393430,'{"time":{"created":1798056393407,"firstToken":1798056393421,"streamed":1798056393425,"completed":1798056393429},"agent":"build","model":{"id":"fixture","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture5','ses_fixture1','assistant',16,1798056393435,1798056393447,'{"time":{"created":1798056393435,"firstToken":1798056393443,"streamed":1798056393445,"completed":1798056393447},"agent":"build","model":{"id":"fixture","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture6','ses_fixture1','assistant',24,1798056393453,1798056393514,'{"time":{"created":1798056393453,"firstToken":1798056393508,"streamed":1798056393512,"completed":1798056393514},"agent":"build","model":{"id":"fixture","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture7','ses_fixture1','assistant',32,1798056393520,1798056393531,'{"time":{"created":1798056393520,"firstToken":1798056393528,"streamed":1798056393529,"completed":1798056393530},"agent":"build","model":{"id":"fixture","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture8','ses_fixture1','assistant',40,1798056393535,1798056393554,'{"time":{"created":1798056393535,"firstToken":1798056393549,"streamed":1798056393551,"completed":1798056393554},"agent":"build","model":{"id":"fixture","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture9','ses_fixture1','assistant',48,1798056393560,1798056393569,'{"time":{"created":1798056393560,"firstToken":1798056393563,"streamed":1798056393565,"completed":1798056393568},"agent":"build","model":{"id":"fixture","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture10','ses_fixture1','assistant',56,1798056393574,1798056393586,'{"time":{"created":1798056393574,"firstToken":1798056393581,"streamed":1798056393583,"completed":1798056393586},"agent":"build","model":{"id":"fixture","providerID":"fixture","variant":"default"},"content":[],"finish":"tool-calls","rawFinish":"tool_calls","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture11','ses_fixture1','assistant',64,1798056393593,1798056393599,'{"time":{"created":1798056393593,"firstToken":1798056393596,"streamed":1798056393598,"completed":1798056393599},"agent":"build","model":{"id":"fixture","providerID":"fixture","variant":"default"},"content":[],"finish":"stop","rawFinish":"stop","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}');
INSERT INTO session_message VALUES('msg_fixture12','ses_fixture1','idle',70,1798056393601,1798056393601,'{"time":{"created":1798056393601},"outcome":"succeeded"}');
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
INSERT INTO session_part VALUES('msg_fixture4','ses_fixture1',0,'tool','call_1',1798056393421,1798056393429,'{"type":"tool","id":"call_1","name":"edit","executed":false,"state":{"status":"error","input":{"path":"/tmp/fixture/work/note.txt","oldString":"missing text","newString":"beta"},"error":{"type":"tool.execution","message":"Could not find oldString in /tmp/fixture/work/note.txt. It must match exactly, including whitespace and indentation."}},"time":{"created":1798056393421,"ran":1798056393424,"completed":1798056393429}}');
INSERT INTO session_part VALUES('msg_fixture5','ses_fixture1',0,'tool','call_2',1798056393444,1798056393446,'{"type":"tool","id":"call_2","name":"edit","executed":false,"state":{"status":"error","input":{"path":"/tmp/fixture/work/absent.txt","oldString":"a","newString":"b"},"error":{"type":"tool.execution","message":"File not found: /tmp/fixture/work/absent.txt"}},"time":{"created":1798056393444,"ran":1798056393445,"completed":1798056393446}}');
INSERT INTO session_part VALUES('msg_fixture6','ses_fixture1',0,'tool','call_3',1798056393509,1798056393513,'{"type":"tool","id":"call_3","name":"write","executed":false,"state":{"status":"error","input":{"path":"/tmp/fixture/work/locked/x.txt","content":"x\n"},"error":{"type":"tool.execution","message":"Unable to write /tmp/fixture/work/locked/x.txt"}},"time":{"created":1798056393509,"ran":1798056393511,"completed":1798056393513}}');
INSERT INTO session_part VALUES('msg_fixture7','ses_fixture1',0,'tool','call_4',1798056393528,1798056393530,'{"type":"tool","id":"call_4","name":"write","executed":false,"state":{"status":"error","input":{"filePath":"/tmp/fixture/work/new.txt","content":"x\n"},"error":{"type":"tool.execution","message":"Invalid arguments for tool \"write\":\n- path: Missing key\n\nArguments provided:\n{\n  \"filePath\": \"/tmp/fixture/work/new.txt\",\n  \"content\": \"x\\n\"\n}\n\nUpdate the arguments and call the tool again."}},"time":{"created":1798056393528,"ran":1798056393529,"completed":1798056393530}}');
INSERT INTO session_part VALUES('msg_fixture8','ses_fixture1',0,'tool','call_5',1798056393549,1798056393553,'{"type":"tool","id":"call_5","name":"read","executed":false,"state":{"status":"error","input":{"path":"/tmp/fixture/work/absent.txt"},"error":{"type":"tool.execution","message":"File not found: /tmp/fixture/work/absent.txt"}},"time":{"created":1798056393549,"ran":1798056393551,"completed":1798056393553}}');
INSERT INTO session_part VALUES('msg_fixture9','ses_fixture1',0,'tool','call_6',1798056393563,1798056393567,'{"type":"tool","id":"call_6","name":"edit","executed":false,"state":{"status":"completed","input":{"path":"/tmp/fixture/work/note.txt","oldString":"alpha","newString":"beta"},"content":[{"type":"text","text":"Edited note.txt (1 replacement)"}],"metadata":{"files":[{"file":"note.txt","patch":"Index: note.txt\n===================================================================\n--- note.txt\n+++ note.txt\n@@ -1,1 +1,1 @@\n-alpha\n+beta\n","status":"modified","additions":1,"deletions":1}],"truncated":false}},"time":{"created":1798056393563,"ran":1798056393564,"completed":1798056393567}}');
INSERT INTO session_part VALUES('msg_fixture10','ses_fixture1',0,'tool','call_7',1798056393582,1798056393585,'{"type":"tool","id":"call_7","name":"write","executed":false,"state":{"status":"completed","input":{"path":"/tmp/fixture/work/new.txt","content":"x\n"},"content":[{"type":"text","text":"Created file successfully: new.txt"}],"metadata":{"truncated":false}},"time":{"created":1798056393582,"ran":1798056393583,"completed":1798056393585}}');
INSERT INTO session_part VALUES('msg_fixture11','ses_fixture1',0,'text',NULL,1798056393597,1798056393598,'{"type":"text","text":"fixture-done"}');
CREATE TABLE "migration" (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
INSERT INTO migration VALUES('20261209143635_add_env_secret',1798056392876);
COMMIT;
